# Concurrency and advisory locking

How the app serialises the operations that would otherwise race — overbooking a
lodge, double-restoring a member's credit, two people holding the same night,
two runners generating one roster, a settle racing a reap. The primary
cross-row mechanisms here are **PostgreSQL transaction-scoped advisory locks**
(`pg_advisory_xact_lock(...)`): they are held for the life of the enclosing
transaction and released automatically on commit or rollback. Narrow
`SELECT ... FOR UPDATE` protocols and one maintenance-only table-lock protocol
also exist and are inventoried below. All writers additionally follow the
status-guarded-claim rule described below.

This doc maps **which locks exist, what each one protects, how they interact,
and the ordering every writer must follow**. Read it before changing any lock
key, adding a capacity/credit/settlement write path, or converting a global lock
to a scoped one (or the reverse).

> Why advisory locks and not unique constraints? Several of these invariants are
> cross-row or cross-table (e.g. "a member can't hold two bookings covering the
> same night" spans `BookingGuest` → `Booking`), or need a **partial** unique
> index Prisma cannot express and `db:check-drift` would then reject. Where a
> DB constraint *can* carry the invariant it is preferred (and, since #1636, the
> credit-restore exactly-once guarantee IS a unique constraint — see below);
> where it can't, an advisory lock serialises the check-then-write instead.

## Writer index

Find your writer below and read that section; each is short enough to read
whole. The rule is `INV-LOCK-001`..`INV-LOCK-003` in
[`docs/invariants/operations.md`](invariants/operations.md); where this guide and
an id disagree, the id wins.

**Cancelling a group, releasing a quote hold or deleting a cancelled booking
(ALP-1197).** Take `lock(1)`, then `acquireLodgeCapacityLock` for the booking's
immutable `lodgeId`, then write the booking. The organiser's cancel does this
separately for each child. An officer placing a capacity hold takes only the
lodge key before the row. If the officer wins, the later cancellation clears
the hold and releases the beds. If cancellation wins while the officer waits,
the officer reads `CANCELLED` under the key and gets 409 without a hold audit. The group
clean-up is different: it still [guards the place it read](#group-settlement-initiation-its-combined-invoice-and-joiner-payers-3672).

Soft deletion takes the lodge key before reloading the booking. Requester
quote cancellation locks the held booking's lodge before claiming the request
and quote. Both expiry sweeps lock the candidate hold's lodge before checking
the pointer and status again. Even on bookings the officer cannot hold,
member merge can hold the lodge key and update an attribution column such as
`createdById` without `lock(1)`. Waiting for the lodge after writing that row
would reverse merge's order. Bed reconciliation can safely take the same
transaction's lodge key again.

`creditAgeUpAdjustmentToAccount` takes only `lockMemberCreditLedger(memberId)`.
After locking it claims a pending adjustment with `updateMany`; only the
winner writes the credit lot and outbox row. It changes no booking or
settlement money and calls no provider inside the transaction. Its other
route, `reserveAgeUpCreditInvoice`, is one guarded `updateMany` with no lock,
run before the note is sent to Xero, that freezes the invoice and its share of
the credit; each claim requires that the other has not happened, so one
adjustment takes one route. After the note is allocated,
`settleAgeUpCreditOnInvoice` takes the same member credit-ledger lock, claims
the reserved adjustment with `updateMany`, and only the winner writes the
remainder's credit lot, if any. Billing confirm still takes only the season
key (`INV-LOCK-001`–`003`).

**The two-tier protocol (#1881).**
[Two tiers, and where the rule lives](#two-tiers-and-where-the-rule-lives) ·
[Tier 1, per-lodge](#tier-1--per-lodge-capacity-claims) ·
[Tier 2, global `lock(1)`](#tier-2--global-booking-status--money-serialisation) ·
[both tiers, global first](#a-writer-that-does-both-takes-both--global-first) ·
[fresh reads after a lock wait](#fresh-reads-after-waiting-on-locks) ·
[status-guarded claims](#status-guarded-claims-defense-in-depth) ·
[the lock(1) transaction budget and its exceptions (#4933)](#the-lock1-transaction-budget-4933).
Guarded row claims and leases:
[email retry (#2362)](#email-retry-authority-uses-a-guarded-row-claim-not-an-advisory-lock-2362) ·
[organiser extra invoices (#4299)](#organiser-bank-transfer-extra-invoices-4299) ·
[one refund note in flight (#3880)](#one-refund-credit-note-in-flight-per-payment-by-claim-order-3880) ·
[Xero retry (#2262)](#a-xero-retry-claims-the-original-row-it-writes-2262-h3-3462-4256-4259) ·
[a refund-note repair's pointer (#4279)](#a-refund-note-repair-adopts-its-pointer-only-in-its-won-completion-4279) ·
[a note's allocation, inbound or the app's own, decides its bank-transfer payment's total (#4449, #5289)](#refund-note-link-writes-racing-a-void-4195-4223) ·
[two callers on one Xero row (#4356)](#two-callers-on-one-xero-operation-row-guarded-outcomes-4356) ·
[an edit's mark on earlier invoice creates (#5552, #5603)](#a-booking-edit-marks-the-primary-invoice-creates-before-it-5552-5603) ·
[a Xero row back on PENDING (#5228)](#a-xero-outbox-row-back-on-pending-and-the-stuck-row-release-compare-and-sets-no-advisory-key-5228) ·
[Xero token refresh (#3454)](#the-xero-token-refresh-uses-a-row-lease-3454-3806) ·
[data-key re-encrypt (#4456)](#the-data-key-re-encrypt-joins-the-row-claims-and-takes-no-advisory-key-4456) ·
[password cost upgrade (#5261)](#stored-password-cost-upgrade-5261) ·
[once-ever alert sweep (#5255)](#once-ever-alert-sweep-against-the-alerts-email-row-5255) ·
[bounce mailbox (#5517)](#the-bounce-mailbox-settings-and-read-position-compare-and-sets-no-advisory-key-5517).

[AI app connections and settings (ALP-653)](#ai-app-connection-writers-alp-653).

Lock-free Stripe writers, each claimed by a unique key
([one section](#stripe-balance-evidence-and-the-clearing-report-no-lock-the-primary-key-and-a-guarded-status-5069)):
the evidence sweep and payout-head status writer (#5069); the journal's fee
and payout postings, `postStripeProviderFacts` (#4520); and the Xero fee and
payout poster, `enqueueStripeXeroPostings` and its outbox handler
`runStripeXeroPostingOperation` (#4997). That poster's settings writer,
`saveStripeXeroPostingSettings`, is a lock-free serializable write of its one
row, in the same section.

**Writer classes.**

| Writer class | Read |
| --- | --- |
| Capacity claim, per-lodge key | [The discipline](#capacity-claim--per-lodge-lock-read-key--lock--re-read) · [who claims, who releases](#capacity-who-claims-who-releases-under-which-lock) · [review approval payment link (ALP-1281)](#the-review-approvals-payment-link-alp-1281) · [lodge admission and hut leaders (#2701)](#composition-lodge-admission-deactivation-and-hut-leader-assignments-2701) |
| Global-cohort money or status transition, `lock(1)` | [The cohort](#the-global-cohort-cancel-capture-settle-release-and-refund-writers) · [additional ask's queue (#4442)](#an-additional-asks-queue-excludes-a-capture-of-its-balance-4442) · [organiser child refunds (#3653)](#organiser-child-refunds-from-the-combined-card-payment-3653-3956) · [ledger lines (#3854)](#booking-ledger-lines-join-the-cohort-3854) · [unpaid ask retirement (#3954)](#retiring-an-unpaid-ask-at-every-reduction-door-3954) · [ended booking (#4316)](#retiring-an-ask-on-an-ended-booking-and-the-never-captured-cancel-4316) · [organiser hand-back (#4042)](#the-organisers-hand-back-joins-the-claim-4042) · [late-capture holds (#2700)](#deleted-modification-refund-tasks-and-late-capture-holds-2700-3639) · [shortfall tasks (#4097)](#refund-shortfall-tasks-in-the-paid-cancel-and-the-capacity-void-4097-4154) · [deleted-modification webhook counterpart (#2760)](#the-deleted-modification-tasks-webhook-counterpart-in-deleted-booking-modification-paymentts-close-or-create-under-lock1-2760) · [late-capture read and edit review settle (#4149, #3032)](#the-late-capture-handlers-shared-writer-and-unlocked-read-and-settling-an-edit-review-on-that-lockless-path-4149-3032) · [night prices (#3191)](#night-prices-on-the-lockless-path-3191-3214) · [money columns (#3219)](#the-bookings-money-columns-and-the-promo-row-lock-3219) · [review completion (#3582, #3791)](#an-edit-reviews-completion-takes-lock1-then-the-members-credit-key-and-its-hand-backs-3582-3791) · [promo row timing (#3257)](#when-the-promo-row-lock-is-taken-and-the-bookings-payment-re-read-3257-3194) · [review reopen (#3498)](#reopening-a-dismissed-edit-review-takes-lock1-3498) · [key scopes (#3170)](#refund-and-charge-key-scopes-and-two-officers-settling-shares-3170) · [charge raise (#3402)](#the-charge-raise-is-single-flight-per-edit-3402) · [refunded total (#3640)](#the-refunded-total-a-safe-write-and-one-lock-order-3640) · [a voided note with no proof of capture (#3911)](#a-voided-note-on-a-payment-with-no-proof-of-capture-3911) · [Payment row first (#4217)](#ledger-row-writers-take-the-payment-row-first-4217) · [booking-edit read](#one-read-inside-the-booking-edit-lock-envelope) · [booking soft-delete](#booking-soft-delete-cancels-its-paymentintents-after-the-commit-never-under-lock1) · [global, lodge, member credit (#2262)](#three-tier-composition-global--lodge--member-credit-2262) |
| Both tiers, `lock(1)` then per-lodge | [Capture, approvals, Internet Banking](#capture-confirm-pending-approvals-and-the-internet-banking-switch) · [waitlist offer window restart (#5433)](#the-waitlist-offer-windows-restart-5433) · [compensating transaction (#2623)](#a-compensating-transaction-gets-its-own-budget-its-own-guard-and-an-operator-door-2623) · [group settlement (#3672)](#group-settlement-initiation-its-combined-invoice-and-joiner-payers-3672) · [race harness (#1881)](#the-postgresql-race-harness-ci-wiring-and-its-probes-1881) |
| Member-night guard, per-member key | [Across lodges](#member-night-guard--per-member-lock-across-lodges) |
| Narrow row or table lock | [Lock raw, read typed (#2289)](#lock-raw-read-typed-2289) · [held-party guests (#3029)](#held-party-guest-rows-before-a-dietary-rebuild-3029) · [ledger back-post (#3583)](#booking-ledger-back-post-3583) · [kept late-capture task (#3635)](#kept-late-capture-task-row-3635) · [capture-receipt manifest (#4525)](#capture-receipt-manifest-the-captures-paymenttransaction-row-4525) · [induction baseline (#2361)](#trusted-legacy-induction-baseline-2361) · [promo codes (#3827)](#promo-code-rows-on-create-and-modification-3827) · [bunk pairing, club theme (#2322)](#bunk-pairing-room-row-and-the-club-theme-logo-writer-2322) · [login throttle (#4609)](#login-throttle-claim-4609) · [member photo (#171)](#member-photo-writer-epic-171) · [Alpine Central Server (#4436)](#alpine-central-server-connection-and-version-recorder-4436) · [other lodges (#4485)](#owned-lodge-list-other-lodges-and-central-lodge-link-writers-4485) · [message board (#4586)](#message-board-posts-and-their-images-4586-4588) · [deletion-request release (#2627)](#deletion-request-approval-release-2627) · [adding one (#2623)](#adding-a-row-lock-update-this-inventory-2623) |
| Member merge (E11 #1937) | [Key order](#merges-key-order-policy-set-lodges-lifecycle-partner-links) · [Member-row fence](#merges-member-row-fence-xero-contacts-and-account-deletion) · [re-read and window](#merges-re-read-guard-matrix-and-transaction-window) · [participant-row wait (#2623 T6)](#member-merge-the-fences-blocking-counterpart-one-savepoint-and-a-bounded-wait-2623-t6-4876) · [bed-allocation cohort (#2595)](#merges-partner-share-prefix-what-it-holds-where-and-why-no-global-key-2595) · [guest-row derivation (#2672)](#merges-guest-row-derivation-and-why-the-date-filter-is-gone-2672) · [evidence and cost](#merges-derivation-against-real-postgresql-and-what-it-costs) · [two checks](#merges-rejected-alternative-and-its-two-checks) · [deadlock analysis](#merges-deadlock-analysis-for-its-edge-set-2672) · [tests and sweep](#merges-tests-its-double-bed-sweep-and-two-consequences) · [no Payment-row wait (#4823)](#member-merge-never-waits-for-a-payment-row-4823) · [booking row first (#4840)](#a-booking-writer-takes-the-booking-row-before-a-member-key-share-4840) · [one Member row at a time (#4855)](#merge-never-holds-a-member-row-while-waiting-for-another-4855) · [one duplicate booking at a time (#4860)](#merge-never-holds-one-of-the-duplicates-bookings-while-waiting-for-another-4860) · [credit-key try-lock (#4517)](#m5c-credit-writers-and-member-merges-credit-transfer-4517) |

**Lock families.** Most keys have a row in
[one table](#every-lock-family-in-one-table); the two contact-home keys are in
[their own section](#the-keys). Subscription billing, the subscription
liability rule, the fee schedule and the backup run claim are in the table
alone. Config-transfer import's order is in
[the hosting policy-set key](#the-hosting-policy-set-key-admin-route-configuration-transfer-and-trigger),
[minimum-stay](#composition-minimum-stay-policy-set-2363),
[roster dates](#composition-roster-date-writers-2586),
[lodge admission](#composition-lodge-admission-deactivation-and-hut-leader-assignments-2701)
[the club-theme writer](#bunk-pairing-room-row-and-the-club-theme-logo-writer-2322)
and [the Xero account mapping save](#the-xero-account-mapping-save-takes-the-config-import-key-5391);
member partner link's in
[merge's key order](#merges-key-order-policy-set-lodges-lifecycle-partner-links);
the legacy `hashtext(<memberId>)` contact-link key's in
[acquisition order](#acquisition-order-inv-lock-002).

| Lock family | Read |
| --- | --- |
| Per-owner hosting coverage | [The key (#2576)](#same-owner-coverage-takes-a-per-owner-key-2576) · [drain and incidents](#same-owner-coverage-the-drain-and-incident-reconciliation) · [across accounts](#same-owner-coverage-across-accounts-the-participant-fence-3039) · [claims and lease](#same-owner-coverage-drain-claims-and-the-owner-notification-lease) |
| Per-trip hosting coverage | [Group Trip (#3039)](#group-trip-coverage-takes-a-per-trip-key-above-the-owner-key-3039) · [cover-invalidation revision (#5239)](#the-trips-cover-invalidation-revision-rides-the-trip-key-5239) |
| Per-member credit ledger | [Global, lodge, member credit (#2262)](#three-tier-composition-global--lodge--member-credit-2262) · [credit restoration (#1636)](#credit-restoration-exactly-once-is-now-structural-1636) · [M5c credit writers (#4517)](#m5c-credit-writers-and-member-merges-credit-transfer-4517) · [marking an overlap as sorted in Xero (#5682)](#marking-an-overlap-as-sorted-in-xero-the-member-key-then-the-documents-key-5682) |
| Membership application and applicant | [Approval mapping (E10)](#composition-application-approval-mapping-e10-1936) |
| Roster date | [Roster writers (#2586)](#composition-roster-date-writers-2586) |
| Minimum-stay policy set | [Composition (#2363)](#composition-minimum-stay-policy-set-2363) |
| Adult-member hosting policy set | [The key](#the-hosting-policy-set-key-admin-route-configuration-transfer-and-trigger) · [hosting policy client](#which-client-reads-the-hosting-policy) · [lockout mode (#2543)](#which-client-reads-the-subscription-lockout-mode-2543) · [Xero lock dates (#3232)](#which-client-reads-the-xero-lock-dates-3232) · [club timezone (#2870)](#which-client-reads-the-clubs-timezone-2870) · [cancellation policy (#3110)](#which-client-reads-the-cancellation-and-non-member-hold-policy-3110) |
| Diagnostics budget reserve | [Composition (AID-2)](#composition-diagnostics-budget-reserve-aid-2-2371) |
| Xero supplementary invoice per anchor | [Holders (#3170)](#xero-supplementary-invoice-per-anchor-who-holds-the-key-3170) · [capture receipt (#3953)](#supplementary-invoice-anchor-the-change-capture-receipt-and-its-planning-gate-3953) · [gap invoice (#4324)](#supplementary-invoice-anchor-a-gap-invoice-and-a-kept-change-capture-4324) · [the gap's task (ALP-1257)](#supplementary-invoice-anchor-a-gap-checked-again-beside-its-own-earlier-invoice-alp-1257) · [proofs and outbox-only write (#3947)](#supplementary-invoice-anchor-the-in-transaction-caller-the-outbox-only-write-and-their-real-postgresql-proofs-3947) · [superseded move (#3403)](#supplementary-invoice-anchor-the-superseded-invoice-move-3403) · [why the key, short-sent, second ask (#3170, #3193)](#supplementary-invoice-anchor-why-3170-created-the-key-the-p2002-abort-the-short-sent-residual-and-the-second-ask-3193) |
| Xero contact home | [Contact-home key (#3367)](#one-xero-contact-one-local-home-the-contact-home-key-3367) · [a school's contact details edit (#5245)](#a-schools-contact-details-edit-the-organisation-contact-key-5245) |
| Xero inbound cycle run claim | [Run claim (#4432)](#xero-inbound-cycle-run-claim-4432) |

**Member money, credit and refunds.**
[Posting command (#4626)](#the-member-money-posting-command-the-callers-lock1-asserted-no-key-of-its-own-4626) ·
[M3b doors (#4627)](#the-m3b-booking-doors-and-member-merges-journal-transfer-4627) ·
[M3c doors (#4628)](#the-m3c-bank-transfer-binding-doors-and-the-confirmation-bridge-4628) ·
[applications and reservations (#4691)](#member-money-applications-and-refund-reservations-the-bookings-payment-row-4691) ·
[credit note spent outside (#4219)](#a-credit-note-spent-outside-the-app-global-then-the-members-credit-ledger-4219) ·
[credit note in Xero (#4270)](#a-credit-note-spent-or-un-spent-in-xero-the-members-credit-ledger-only-4270) ·
[overpayment-backed credit (#5204)](#overpayment-backed-credit-the-hand-back-the-spend-and-the-return-under-the-members-credit-ledger-5204) ·
[converting an overpayment (#5204)](#converting-an-overpayment-into-credit-the-member-key-then-the-documents-key-5204) ·
[a member's own money as a Xero receipt (#5527)](#a-members-own-money-as-a-xero-receipt-the-owners-key-then-the-documents-key-5527) ·
[released credit (#4253)](#a-request-for-released-credit-the-recovery-claim-and-one-global-key-close-4253) ·
[cancellation credit notes (#2400)](#membership-cancellation-credit-notes-one-per-invoice-structurally-2400) ·
[paid another way (#3372)](#closing-a-dead-card-refund-as-paid-another-way-3372) ·
[nothing left owed (#4368)](#settling-a-dead-card-refund-without-money-nothing-left-owed-and-try-the-card-again-4368) ·
[refused refund re-plan (#4083)](#a-refused-card-refunds-re-plan-fenced-writes-no-advisory-key-4083-4096-4103-4144) ·
[recovery preflight (#4359)](#charge-backed-refund-recovery-preflight-4359) ·
[refund failed later (#4104)](#a-card-refund-that-failed-later-the-payment-row-lock-and-a-try-of-lock1-4104) ·
[primary invoice link (#3980)](#an-edit-against-the-primary-invoices-link-the-payment-row-lock-no-advisory-key-3980) ·
[combined group invoice manifest (#4525)](#the-combined-group-invoices-export-manifest-no-lock-the-unique-keys-4525) ·
[a Stripe dispute's record (#4911)](#a-stripe-disputes-record-4911) ·
[a deposit settle and its balance request (#5008)](#a-deposit-settle-and-its-balance-request-the-manual-settles-tiers-no-new-key-5008) ·
[the four-way Dismiss of a hand-back (#5355)](#the-four-way-dismiss-of-a-bank-or-cash-hand-back-lock1-the-booking-row-the-payment-row-not-now-takes-none-5355) ·
[Stripe balance evidence and the clearing report (#5069)](#stripe-balance-evidence-and-the-clearing-report-no-lock-the-primary-key-and-a-guarded-status-5069).

**Xero refund-note links.**
[Stripe repair (#2901)](#stripe-refund-note-link-repair-no-advisory-key-the-payment-row-first-2901-alp-923) ·
[shared edit note recount (#5466)](#a-shared-edit-notes-recount-after-a-direct-row-changes-lock-free-5466) ·
[heal (#4161)](#refund-note-link-heal-4161) ·
[deleted payment (#4531)](#retiring-a-deleted-xero-payments-link-4531) ·
[voided bank transfer (#4162)](#voided-bank-transfer-refund-note-follow-up-4162) ·
[voided card refund (#6010)](#marking-a-voided-card-refund-note-spare-6010) ·
[its answer (#6010)](#an-officers-answer-about-a-voided-card-refund-note-6010) ·
[resolve by hand (#4421)](#resolve-by-hand-records-the-refund-note-lock1-then-the-payment-row-4421) ·
[racing a void (#4195)](#refund-note-link-writes-racing-a-void-4195-4223) ·
[retiring a note Xero cannot find (#5233)](#retiring-a-refund-note-xero-cannot-find-5233) ·
[undoing its retirement (#5678)](#undoing-a-refund-note-retirement-5678) ·
[account-credit notes (#4347)](#refund-note-link-writes-racing-a-void-4195-4223) ·
[metadata merge (#4445)](#the-link-funnels-metadata-merge-one-statement-no-lock-4445).

**Operations.**
[Migration lock timeout (#3377)](#the-migration-lock-timeout-3377) ·
[reauthentication challenge (#4616)](#reauthentication-challenge-4616) ·
[authenticator code step claim and failure count (#5610)](#authenticator-code-step-claim-and-the-failure-count-5610) ·
[rules of thumb](#rules-of-thumb-when-working-here).

## AI app connection writers (ALP-653)

`approveMcpConnection` takes the existing member lifecycle key through
`acquireMemberLifecycleLocks` before reading or replacing grants, so two
approvals cannot leave two active connections to the same app. Under that
lock it re-reads the member (`deletedAt`, `canLogin`) and writes nothing if
an erasure, merge or disabled login committed while it waited. It takes no
booking, lodge or money key: member lifecycle precedes grant rows and the
new grant's member foreign-key reference, matching merge and deletion's
member-before-grant order (`INV-LOCK-001`, `INV-LOCK-002`). Token issuance
claims the ACTIVE grant row before inserting tokens; revocation claims that
same row before deleting credentials. None calls a provider under a lock.

The MCP settings writer claims its singleton with an upsert that updates its
id to itself, then reads the returned previous values and writes the new
settings and audit row in that transaction. Even concurrent first saves are
ordered before the previous-value snapshot. These sites are covered by
`mcp-approval.test.ts` and `mcp-admin-routes.test.ts` (`INV-LOCK-003`).

## The two-tier protocol (#1881)

### Two tiers, and where the rule lives

The multi-lodge migration split what used to be one club-wide lock into two
tiers. **Getting the tier — and the acquisition order — wrong re-opens the exact
money/capacity races the locks exist to prevent.**

**The rule itself has one home, and it is not this page.** `INV-LOCK-001` (which
tier a writer takes), `INV-LOCK-002` (global before per-lodge, and the single
mint of the per-lodge key) and `INV-LOCK-003` (every Tier-2 site is registered
with its own reason) state it, in
[`docs/invariants/operations.md`](invariants/operations.md); cite those ids in a
review, a guard message or an issue. What follows **expands** them against the
real writers — which cohort each sits in, and why — which is work the ids
deliberately do not do. Expanding is not restating: this section may say more
than an id, and it may say it about a named writer, but it may not say something
different. If this section and an `INV-LOCK-*` id ever disagree, the id is the
rule and this section is the defect.

### Tier 1 — per-lodge capacity claims

`acquireLodgeCapacityLock(tx, lodgeId)` (`lodge-capacity-lock.ts`, re-exported by
`capacity.ts`) serialises **bed/capacity claims for ONE lodge**. Capacity claims
at different lodges never contend on this key. Every path that reads occupancy
and then claims a bed (create, confirm-from-draft, settle-to-CONFIRMED,
date/guest modification, waitlist confirm, the Internet-Banking capacity gate)
takes this lock keyed on the booking's own lodge. Some of them take the Tier 2
key first (below): a draft or confirmed create (`createDraftBooking`,
`createConfirmedBooking`), a cancel, a settlement, a date change and a refund
queue behind it whichever lodge they touch, so two members booking different
lodges still queue behind one another. A waitlist create
(`createWaitlistedBooking`) takes this lodge key, then its member-night keys,
without the global one.

**A repeated press is answered under this key** (ALP-1093, `INV-PAY-182`). Each
of the three creates calls `stopRepeatPress(tx, …)` as its first statement after
`acquireLodgeCapacityLock`: two requests of one press queue on that key, so the
second sees the first one's committed `BookingCreateRequest` row (`INV-LOCK-005`)
or none, and rolls back with nothing written. `recordAttempt` then writes the row
in the same transaction. No advisory key, tier or order is new
(`INV-LOCK-001`–`INV-LOCK-003`): the row's foreign keys share-lock the member and
booking rows the booking insert has just touched. The one new wait is on the
unique pair, when two presses with one key name different lodges, so hold
different lodge keys, and at least one is a waitlist press, which does not take
`lock(1)`. The second waits at its insert, holding its lodge key, its
member-night keys, its promo rows and, if it is a draft or confirm, `lock(1)`,
until the first commits; it then fails with P2002 and rolls back, and the route
answers from the first booking.
**The row is therefore written after the promo rows are locked, in all three
creates**: a waitlist press that wrote it first would hold the pair while waiting
for a promo row the other press holds, and deadlock with it. The looks before and
after the transaction take no lock.
**The booking row always comes before the press row.** Deleting a draft locks its
booking, then its press through `SET NULL`, so a member merge resolves press
collisions straight after `applyMoves`, not with its other resolvers: the other
way round, merging an officer's duplicate account deadlocked with the deletion of
a draft that officer had saved. Raced in
`booking-create-same-press.realdb.test.ts`.

**A waitlist position read takes no lock** (#5402, `INV-CAP-041`). The position
is display only and drives no decision, so a screen or API reads it through
`getWaitlistPositions` on `prisma` with no advisory key; taking `lock(1)` would
queue page renders behind the club-wide waitlist serialisation. It reads the
queue first, then the cross-lodge order setting only when another lodge's entry
named the target's lodge. Nothing writes both, so a commit between the two
statements still yields a number that was true at some moment. The one change
the second read alone can pick up is the club flipping its cross-lodge order,
and then the number is the new setting's, which can differ by several places;
the next read is consistent either way.
Inside a writer (`createWaitlistedBooking`, the offer pass, `expireStaleOffers`,
return-to-waitlist) the read runs on the writer's own `tx` after its locks, so
it sees the writer's changes.

Stated limit: a position quoted in an email or audit row can be one place out
when a change the writer's locks do not exclude commits at the same moment:
(a) an officer flips a booking's "No emails" switch, which takes no advisory
lock (new with #5402, because positions used to ignore the switch); (b) under
`MERGED`, any change to another lodge's opt-in entry, such as a create, a
cancel or an expiry revert there; (c) two creates at the same lodge storing
`createdAt` in the opposite order to the order they took the lodge key (true
before #5402 as well). Screens are right on the next read, and nothing branches
on the number. No writer's key, order, participant or transaction changed.

**The re-offer after a lapsed offer changes no lock** (#5410, `INV-CAP-042`).
`expireStaleOffers` still reverts every stale offer in one `lock(1)` transaction
under each offer's own lodge key, then, after that commit, runs the offer pass
once per lapsed offer, in join order, where it used to run once per distinct
range. Each pass is the same `processWaitlistForDates` transaction as before:
`lock(1)`, then the sorted capacity keys of all active lodges, the freed and
default lodges and every candidate's own lodge, before any booking row, inside
`LOCK1_HOLDER_TRANSACTION_BUDGET`. A closed lodge still needs its key when
an entry there can get an offer elsewhere. Both the lock query and the
under-lock read use `waitlistCandidateWhere`. The pass offers only at open
destinations. It reads entries only at lodges it locked (ALP-1197): one that becomes
offerable elsewhere while it waits keeps its place for a later pass.
The lapse it is handed only reorders the
candidates it has already read under those locks (`orderWaitlistOffers` is
pure). A lapse from another lodge also makes the pass read the club's
cross-lodge order setting, inside the same transaction, even when no opt-in is
waiting (ALP-1211); before, only a waiting opt-in did. That read takes no lock,
and the offer write is unchanged. A sweep can now run more passes, each
its own short transaction, so none holds a lock for longer. No key, tier,
order, guarded claim or budget changed.

Three consequences, stated as limits. (a) One offer per lapsed offer means
several lapses on the same nights can put out more offers than there are free
beds. Offers never held capacity (`INV-CAP-011`), the number out never rises
above what it was before those lapses, and a later confirm re-checks capacity
under the lodge key and, finding the place gone, returns the member to the
waitlist with a message saying so. (b) The passes take the global and lodge
keys one at a time, after the revert commits, so two sweeps running at the same
moment each know only their own lapses: for one round, two members who lapsed
can be offered each other's places, and the next sweep that expires those
offers sees both. Production runs one cron instance, and within it
`isWaitlistCronRunning` stops a run overlapping the one before. (c) A pass that
fails, by throwing before its transaction or by its transaction failing
(`processWaitlistForDates` returns `failed: true`), is logged and counted and
the remaining passes still run. The cron adds the count to a tally kept across
its transaction-start retry attempts, recorded before its next step, and throws
`WaitlistReofferFailedError` only after the retry loop, so a retried attempt
cannot lose the failure and the failure itself is never retried: the reverts are
committed, and a retried sweep would find nothing left to re-offer.

**An edit that frees a bed starts one offer pass after it commits** (ALP-1219).
Guest removals, batch edits, date changes and officer date shifts read the
booking back at the end of their transaction, under the locks they already hold.
For a booking that held beds before the edit, they compare the beds it needs on
each night before and after (`readNightsFreedByEdit`); a status that stops
holding beds frees none by itself. An officer shift alone also compares an entry
with a live offer, and the nights it gives up go back to the queue at the lodge
that offered them (ALP-1256). When a kept night lies between freed ones, the answer
names each run of freed nights and the pass considers only entries that want one
of them. The answer leaves the transaction with the result, and after the commit
the caller hands it to `startWaitlistPassForFreedNights`. Date changes and
officer shifts passed the whole old stay until ALP-1256. The pass is the
`processWaitlistForDates` transaction above, not awaited, with a failure only
logged. For guest DELETE, declined or lapsed member-guest requests, the date
change and the batch edit (including `deferredPostCommit`), it starts last, in a
`finally`: the edit's payment steps take the global key first, and one that
throws does not lose the pass. An officer shift has no payment step, so it
starts the pass after its email. The pass never runs inside the edit's
transaction, so it never waits on a key its own edit holds. A replayed removal
finds no guest, and a replayed edit frees nothing, so neither starts one. No key,
tier, order, guarded claim or budget changed.

#### The waitlist offer window's restart (#5433)

`restartWaitlistOfferWindow` (`waitlist-offer-window-restart.ts`,
`INV-CAP-043`, owner decision D2) is a new `lock(1)` site, registered as
`restartWaitlistOfferWindow#1` (`INV-LOCK-003`) on the shared budget
(`INV-LOCK-006`). The owed offer notice's sweep runs it after the commit it
recovers, just before it sends an offer email the first attempt never sent.
It takes `lock(1)` because every writer of an offer's lifecycle does (the
offer pass, `expireStaleOffers`, the same-lodge confirm and its revert, the
cross-lodge confirm's three phases and its reverts, the past-date cancel, the
admin force-confirm and return to the waitlist), then up to two lodge keys
through `acquireLodgeCapacityLock`, in sorted order (`INV-LOCK-002`): the
booking's own, which the expiry and the confirm take for the same offer and
which the revert below needs for its beds, and the offered lodge's (ALP-1221).
Switching a lodge off holds that lodge's key
(`src/app/api/admin/lodges/[id]/route.ts`), so the offered lodge cannot close
between the restart's read of `Lodge.active` and its commit. The booking's lodge
never changes, and its offered lodge changes only under `lock(1)`, so the ids
read before the lodge keys still hold after them. It re-reads the offer after
the keys and claims with one `updateMany` guarded on `WAITLIST_OFFERED`, the offer's
`waitlistOfferedAt` and its original deadline (`waitlistOfferExpiresAt` of the
offer time), so it moves a deadline at most once per offer, writing only
`waitlistOfferExpiresAt` (and Prisma's `updatedAt`). A lost claim writes and
sends nothing. When the offered lodge is switched off it does not restart: it
runs the cross-lodge confirm's revert (`revertOfferToWaitlisted`,
`waitlist-offer-revert.ts`), whose `updateMany` is guarded on the status, the
offer's fields and `updatedAt` as just read. A lost revert throws, so nothing
is written and the notice stays owed: an edit outside `lock(1)` may have moved
only `updatedAt`, leaving the offer live. The club's timezone and the sweep's
clock are passed in; no provider call or new key, and the one settings read is
the put-back's: its bed reconciliation asks, through the same transaction,
whether the bed allocation module is on. The "No emails" switch is set
without `lock(1)`, so the re-read of it can be stale by a moment: the only
effect is an extended window for an email then withheld. Whether the owner's
address can be emailed at all (not a placeholder, not on the email block
list) is read by the caller before the restart, outside any transaction; an
address suppressed between that read and the send is recorded `BOUNCED` by the
email core, which the post-send read counts as not told.

Retiring a replayable `FAILED` offer email once the offer is over
(`retireReplayableEmailRow`, the retry cron's own retirement) is one
`updateMany` guarded on the row exactly as read (status `FAILED`, attempts and
bodies), and the retry cron claims a row the same way, from `FAILED` to
`QUEUED`, so of the two only one can win and a lost retirement changes nothing.
Three writers use it: the retry job itself, after its "still wanted?" check
(`email/retry-still-wanted.ts`) finds the offer over, the block a complaint
alert reports lifted (#5568), or a silent edit's payment request whose first send failed and that is no longer
owed as asked (its check reads the booking and, outside any transaction and
within 30 seconds, Xero; it writes nothing), with no advisory key; a
sweep that finds the offer moved on, with none; and `expireStaleOffers`, inside
its lock(1) and lodge-key transaction and before it decides who was told: a
database-only read and write by primary key, adding no key and no provider
call. Stated limit: a replay the job claimed between its check and its send
still goes, stating the deadline it was rendered with, or the block an officer
lifted in that moment.

The cross-lodge confirm claims the entry in its second and third transactions
on the row its first one read, `updatedAt` and the deadline included, so a
restart between the phases would make those claims match nothing and strand
the entry beside the new booking. Each later phase therefore re-reads the row
under its locks and, when every other column still equals the first phase's
read, claims on the two columns the restart writes as they now stand
(`offerSnapshotAcrossWindowRestart`, `waitlist-offer-epoch.ts`). Any other
change still fails the claim, as before, and that includes the restart putting
an unsent offer back on the waitlist, as an expiry between the phases does. The same-lodge confirm and the admin
force-confirm and return-to-waitlist routes claim inside the transaction that
re-read the row, so a restart cannot fall between their read and their claim.

Racing the expiry: both take `lock(1)` first and re-read, so they never both
act on one offer. The expiry selects stale offers after taking it, so a
restart that committed first leaves nothing stale to revert; an expiry that
committed first leaves a `WAITLISTED` booking, and the restart's claim is
lost. The restart leaves at least the waitlist wait
(`WAITLIST_NOTICE_SWEEP_AFTER_MS`) on the deadline it sends, or sends nothing,
so the email's row normally exists before the expiry can select the offer.
What locks cannot close, stated as a limit: the send runs after the restart
commits, so a confirm or cancel committing in between leaves an offer email
for an offer that has just moved on, and a send failing before its row leaves
a restarted offer untold until the next sweep. The waitlist's owed markers themselves join
the offer pass's and the expiry's transactions under the keys they already
hold: one primary-key insert each, with `skipDuplicates`, never a caught
unique-key error. The expiry also reads, through its own client, which lapsed
offers were never told (three primary-key reads), so a lapse and its marker
(the member's "offer expired" email, or for an offer never told the officers'
alert, owner decision D5) are one decision, written in one insert. Forced in both orders against
PostgreSQL by `waitlist-owed-notices.realdb.test.ts`.

#### The review approval's payment link (ALP-1281)

`issueReviewApprovedPaymentLink` (`payment-link-review-approved.ts`) mints the
payment link an approved review emails to an owner who cannot sign in. It takes
one key, the booking's lodge through `acquireLodgeCapacityLock`
(`INV-LOCK-001`, `INV-LOCK-002`), in its own short transaction after the
approval's `lock(1)` then lodge transaction has committed. It claims no bed and
changes no status or money, so it does not take `lock(1)`, and it adds no key,
tier or global site (`INV-LOCK-003`).

It takes the lodge key because every revoke-then-create of a payment link does:
the confirm-pending job, the split-guest button and the `/pay` re-issue. All
four share `mintFreshPaymentLink` (`payment-link-mint.ts`), so one booking never
has two live links. Under the key it reads the booking again: deleted, no longer
approved, paid, cancelled or nothing owed means no link and no email, and the
older link stays as it was. So it does when "No emails" is on, the booking has
switched to internet banking (its invoice asks for the money), a `PENDING`
booking has a saved card (the confirm-pending job charges that, never beside a
live link), a charge to that card is in flight (`savedCardClaimAt`), the stay's check-in day is over, an account-credit choice is unspent,
or the address the caller holds is no longer the owner's current one (their
parent's, while they inherit it) or cannot receive mail. The lodge never changes, so the id read before the key still holds.

The email goes after that transaction commits. If it was not sent, the new link
is revoked by row id, so a newer one survives. The officer's reply waits at most
10 seconds for this; the send and the revoke then finish without it. Stated limits: a payment between
the mint and the send leaves an email whose link says there is nothing to pay,
and a stop between them leaves a live link nobody was sent, which the next mint
revokes. Raced against PostgreSQL by
`review-approved-payment-link.realdb.test.ts`.

### Tier 2 — global booking-status / money serialisation

`pg_advisory_xact_lock(1)` (the literal global lock) serialises **status
transitions and money side effects that must be mutually exclusive across the
whole booking regardless of lodge**: cancel, capture/settle, hold-release, the
group-settlement reaper, refunds, and credit restoration. These are not
per-lodge concerns — a cancel and a capture of the *same booking* must exclude
each other whatever lodge it is at — so they share the single global key.
Bed-allocation writers also join this cohort when their rows must not cross a
cancellation/lifecycle prune: inventory writes, placement/move/range, explicit
auto-allocation, approval, and reviewed removal all take global before their
lodge tier even though they do not themselves move money. **Member merge is the
one documented exception** — it is a bed-allocation writer that takes the lodge
tier and deliberately not this key, because it runs on a 120s budget; see "Merge
joins the bed-allocation cohort" (#2595).

Each of these call sites is registered individually — its stable identity, its
tier, and the counterpart or race that makes the narrow tier insufficient — in
`GLOBAL_LOCK_SITE_REGISTRY` (`src/lib/__tests__/advisory-lock-guard.test.ts`).
That registry is where a site's reason is registered and enforced: a new Tier-2
site fails CI by name until one is written, and a registration that no longer
matches a live site fails as stale rather than approving nothing
(`INV-LOCK-003`). Where a section of this page walks one of those sites in more
detail — the deleted-booking refund tasks below are the longest example — it is
expanding that entry and must agree with it; if the two ever diverge, the entry
is what CI enforces and this page is the defect.

### The lock(1) transaction budget (#4933)

The wait for `pg_advisory_xact_lock(1)` happens inside an interactive
transaction's callback, so it counts against its `timeout` (default 5 s).
`maxWait` (default 2 s) limits only how long the transaction waits to start, for
a pooled connection. A Tier-2 writer that keeps the defaults loses to any
legitimate holder that runs longer: bed-range assignment and group settlement
are each allowed 30 s. The loser rolls back cleanly, but before #4933 booking
create then answered a member with a 400 "Failed to create booking", which reads
as "your request was wrong".

The rule (`INV-LOCK-006`): a transaction that waits for lock(1) passes
`LOCK1_HOLDER_TRANSACTION_BUDGET` (`src/lib/db-transaction.ts`, `maxWait` 10 s /
`timeout` 30 s) - the one definition, so a writer can outlast the longest holder
it queues behind - and its route maps P2028 / P2034 through
`isTransactionContention` to a retryable 503. `withOptionalTransaction` takes the
budget as an optional third argument and applies it only to the transaction it
opens; a caller-supplied `tx` keeps its opener's budget, and in tx-mode the
service takes neither lock(1) nor options. Every lock(1) opener in the tree is
on the constant, an alias of it, or a commented exception: the follow-up to
#4933 moved the writers still on Prisma's defaults and the copied or partial
literals, and `lock1-transaction-budget-census.test.ts` now fails on a new one.
The classified list, with each exception and its reason, is
[`audits/lock1-transaction-budgets.md`](audits/lock1-transaction-budgets.md).
Two writers that arrived after the follow-up: the disputed hand-back reduction
(`reduceDisputedHandBack`, #4998) is on the budget and answers contention with
its sibling dismissal's one-step 503; the saved-card claim release
(`runSavedCardClaimRelease`, #5129) keeps 5 s / 10 s as the fifth exception,
for the compensating-transaction reasons below, and never answers "try again"
because it runs after the card was tried.
Interactive routes answer contention through `transactionContendedResponse`
(`src/lib/transaction-contended-response.ts`): 503, `Retry-After: 2`, and a
"check the current status" message where an earlier step may already have
committed; a captured-payment or already-committed recovery answer still wins.
Crons and webhooks rethrow and keep their own retry. `POST /api/bookings` answers contention on its draft, confirmed and
waitlisted paths with 503, `Retry-After: 2` and "The booking system is busy right
now. Nothing was saved, so please try again in a moment." The booking wizard and
the admin booking page already show the server's message. Lock order inside
both create transactions is unchanged: global, then `acquireLodgeCapacityLock`,
then the member keys.

**The pool trade-off.** A waiter holds its pooled connection for as long as it
waits, so a wider budget swaps opaque failures for pool pressure: a burst of
creates queued behind a 30 s holder can occupy every one of a web slot's 10
connections (`DEPLOYMENT.md` -> "Connection pool sizing") for longer than it did
on the defaults, and other pages on that container wait for `pool_timeout`
(10 s) meanwhile. That is accepted deliberately - the requests that wait now
mostly succeed instead of failing - and `connection_limit` is unchanged. If load
shows the pool starving, the remedies are shrinking the lock(1) hold (moving
read-only preflight before the lock) or reserving pool headroom for lock(1)
writers, not shortening the budget back below the longest holder.

### Paid future-booking import (#5005, child A)

The engine imports one booking at a time; it never holds the global key for a
whole file. `writeOneBooking` takes `lock(1)`, then the selected lodge's
`acquireLodgeCapacityLock`, then sorted member-night keys. Its manual settlement
re-enters the first two locks and takes the owner's credit key through the
existing settlement body (`INV-LOCK-001`, `INV-LOCK-002`). The registered site
is `writeOneBooking#1` (`INV-LOCK-003`). Each booking's transaction runs on
`LOCK1_HOLDER_TRANSACTION_BUDGET` (`INV-LOCK-006`).

The lodge id and parsed file are immutable inputs. Under the locks the writer
re-reads the lodge, members and imported reference, repeats the planner's
person-night, hosting, supervision and capacity checks, and claims a PENDING
row with `updateMany`. A lost claim creates no booking. The partial unique
index additionally excludes a second live reference per lodge. The booking,
settlement, ledger, journal, events and row result commit together. Refusals
roll back that transaction and are recorded with another PENDING-guarded update;
a concurrent successful import cannot be overwritten by the refusal.

Journal tax context and dietary settings resolve before the transaction
(`INV-LOCK-004`); no provider call runs inside it. The hosting drain and audit
run after commit. See the [engine contract](design/booking-import.md) for the
read-only preview, digest and resumable batch.

Reversal (child B) also works one booking at a time. A paid stay's row is
claimed inside `reverseManualBookingPayment`'s transaction (lock(1), the lodge
key, then the Payment row) through its `beforeReverse` hook, which re-reads
"untouched" under those locks; the batch adds no key of its own there. A free
stay claims its row under lock(1) then the lodge key at the registered site
`reverseOneRow#1`. The cancel that follows is `cancelBooking`'s own claim,
asked with `refuseRefund`: its paid-path claim throws, rolling back, before any
write if the policy would give anything back. A lost row claim moves nothing.

Giving a cancelled imported booking's refund as account credit (child D,
`giveImportedRefundAsCredit`, `INV-PAY-165`) takes a hand-back completion's
locks in its order: `lock(1)`, the booking row (`lockBookingRowForOwnerRead`),
the owner's `lockMemberCreditLedger`, then the Payment row. Mark paid back
(`resolveManualRefundTask`) takes `lock(1)` first for the same task, so the two
buttons serialise and the second finds the task closed. Like it, this refuses a
late transfer's task before the claim where an older server settled what may be the
same money (`refuseIfOlderServerSettledSameMoney`, ALP-1136). The claim is an
`updateMany` on status OPEN and the amount shown; the allocation, credit,
journal withdrawal and the Xero note's outbox row follow it in the same
transaction, on `LOCK1_HOLDER_TRANSACTION_BUDGET`. The registered site is
`giveImportedRefundAsCredit#1`; it adds no key. After the claim it reads
`readCardPlanHeldBack` under those locks and allocates past the superseded
hold-back and the cash open card refund rows still owe (ALP-1063,
`INV-PAY-150`), as an edit's account credit does; short of headroom, it is
refused and rolls back, the task left OPEN. No new key, order or
participant. The member email and the Xero worker's nudge run after commit.

### A writer that does BOTH takes BOTH — global first

Many writers do both tiers at once: a Stripe capture claims capacity **and**
moves money; a date modification reprices/refunds **and** re-checks capacity; a
request approval converts a held booking **and** claims its beds. Every such writer:

1. takes the **global `lock(1)` FIRST**, then
2. takes the **per-lodge lock**.

The global-before-per-lodge order is fixed everywhere so composing the two can
never deadlock. Writers that compose several *same-family* locks (multiple
per-lodge locks, or multiple per-member locks) acquire them in **sorted key
order** for the same reason. (`INV-LOCK-002`.)

### Checking caller-held locks (#4929)

Exports ending in `LockHeld` or `LocksHeld` inspect `pg_locks` before relying
on their caller’s locks (`INV-LOCK-003`). The global check lives in
`global-lock-held.ts`; the lodge check lives beside the single key mint in
`lodge-capacity-lock.ts`. A missing key throws `GlobalLockNotHeldError` or
`LodgeCapacityLockNotHeldError`; the member credit-ledger check
(`assertMemberCreditLedgerLockHeld`, beside its key in
`member-credit-ledger-lock.ts`) throws `MemberCreditLedgerLockNotHeldError`.
All three ask one probe, `isAdvisoryKeyHeldBySession`
(`advisory-key-held.ts`); only those three modules import it. The lodge and
member-credit checks pass the same key expression their acquire uses. The
global check passes the literal key 1 and acquires nothing; the one acquire in
that module is `tryAcquireGlobalLock` (#5535), which never waits
(`INV-LOCK-002`, `INV-SSOT-001`).
Only this session's granted, exclusive hold in this database counts, so another
connection's hold, a shared hold, or a different key is refused. These checks
acquire nothing. A key-only
lookup may precede the lodge check; mutable state is still re-read afterward.
The member-merge sweep checks its supplied lodge keys without requiring global.
The export census prevents an unchecked entrypoint from being added, and
`lock-held-writer-refusal.test.ts` proves each writer checks the lodge its own
rows sit in. The real-PostgreSQL proof of the probe,
`bed-allocation-lock-held.realdb.test.ts`, runs in a required
real-PostgreSQL shard; `advisory-key-held.realdb.test.ts` holds each key on a second
connection and proves all three checks refuse it.

### Fresh reads after waiting on locks

Lock, re-read, claim requires READ COMMITTED (`INV-LOCK-005`). Leave Prisma's
`isolationLevel` unset on advisory-lock transactions: Serializable and Repeatable
Read keep the snapshot from the first statement, including a settings read before
lock acquisition. A credit, refund request or family link committed while the
former-member anonymisation job waits must be visible to its blocker checks.
The job retains global → lifecycle → credit → Member row order and its guarded
claim; each failed member is logged and counted as blocked before continuing,
and any such failure records the run FAILURE and reports it once (counts only).
The lease is released in `finally`. Member merge relies on the same fresh-read
rule. The isolation census shares the inventory's raw-lock matcher and derives
helper reachability from source instead of keeping another list of lock names.

### Which client reads the club's financial year-end (#5604)

The year-end month dates every season, so a writer that judges liability,
age tier or a hosting season needs it, and none may read it under its locks
(`INV-LOCK-004`). `clubFinancialYearEndMonth`, `refreshFinancialYearConfig`,
`clubCurrentSeason`, `clubCurrentSeasonYear` and `clubSeasonOfStoredDate`
read the admin override on the module client and, with none set, may call the
Xero organisation; `financialYearEndMonthWithoutProvider` reads two stored rows
and never calls Xero. A writer resolves the month once, before its transaction
opens, and passes it in as a value, as it does the club's timezone: a request
once per request, a cron or worker once per run (lazily, at its first settle).
A post-commit hosting drain uses the month its writer hands it. Handed none
(most request writers), it resolves one itself, once per drain, at the first
item it claims and before that item's transaction. The process cache in
`financial-year.ts` is never the answer (lint bans it outside the admin
layout's fallback).
`lock-bound-club-zone-outside-transaction.test.ts` lists all six resolvers in
`LOCK_BOUND_INDIRECT_RESOLVERS`, so a call inside a transaction-aware service
outside its named pre-transaction function fails.

### Adding a row two requests can add

To add a row only if it is missing, use `createMany` with `skipDuplicates: true`,
then read the row if you need it. Never use an `upsert` with an empty `update`:
Prisma (7.10.1) runs that as a read and then a separate insert, so two requests at
the same moment can both miss the row. The second then fails on the unique key
(P2002) and takes its whole transaction with it (ALP-1253, ALP-1265, ALP-1299).
That `upsert` is safe only where a lock already keeps every other writer of that
row out.

`createMany` is one `INSERT ... ON CONFLICT DO NOTHING`. It waits for another
transaction that is changing the same row and has not committed. Where that wait
could hold up a page or meet another lock, read first and add only what is missing.
The read saves the wait; `skipDuplicates` is still what makes it safe. A caller
whose next statement writes the same row would wait there anyway, so it needs no
read.

### Status-guarded claims (defense in depth)

Every status-transition write in the cluster is a **status-guarded
`updateMany`**, not a bare `update` by id:

```ts
const claimed = await tx.booking.updateMany({
  where: { id, status: <expected status(es)> },
  data: { status: <new status>, ... },
});
if (claimed.count === 0) { /* lost the claim — bail, no side effects */ }
```

Under the correct lock this is belt-and-braces (the under-lock re-read already
established the status), but it makes the "no clobber" guarantee **structural**
rather than purely lock-dependent: a writer that somehow slipped the lock still
cannot flip a booking a concurrent writer already moved.

### Email retry authority uses a guarded row claim, not an advisory lock (#2362)

`cron-email-retry.ts` composes no booking, capacity, membership-lifecycle, or
money mutation. It reads the booking and recipient only to decide whether a
retained authenticated detail URL may still be disclosed to the current
direct/inherited mailbox, re-finalizes the local delivery copy, then keeps the
existing `EmailLog` `FAILED -> QUEUED` guarded `updateMany` claim before SMTP.
That claim, a fail-closed retirement, and every other write before the claim
(#5569) match the selected row's status,
attempt count, legacy body, and rollback-isolated booking body, so only one
concurrent runner can move the snapshot; losing any of these guards sends nothing.
The additive `EmailLog` authority columns introduce no advisory-lock key or
transaction participant; provider delivery remains outside a database
transaction. Since #5433 the job first sweeps the owed notices
(`cron-email-retry-job.ts`): single guarded statements on `OwedNotice` (and
the legacy `AlertCooldown` bump markers), no transaction and no advisory key. New booking rows keep `htmlBody` null and retain retry HTML only in
`bookingRetryHtmlBody`, which the old worker cannot select after rollback.

### Organiser bank-transfer extra invoices (#4299)

Extras are money writers in the existing global cohort (`INV-LOCK-001`).
Each edit queues its change-anchored invoice after writing the change history,
inside its existing global → lodge → member locks, then takes the existing
supplementary-anchor key last (`INV-LOCK-002`). Historical repair uses that
same anchor protocol without booking or payment mutations. Contact resolution,
invoice creation and app email delivery happen outside these transactions.

`syncOrganiserExtraInvoiceCash` takes global then the child's Payment row,
materialises its original combined-invoice share before introducing extra cash
transactions, and records only the cash delta. The M6a receipt door uses this same
transaction and row after the legacy settlement sync. Its posting context is
resolved before the transaction (`INV-LOCK-004`). Cancellation and reduction
planners reserve waived amounts and invoice-specific refund notes under their
existing global claims; group cancellation freezes this plan under global and
re-reads each Payment under its row lock. Raced cash's compensating
hand-backs (`reserveOrganiserExtraRacedCash`) also take global: every plan's
share is a delta over the rows re-read under it, backed by unique scope and
occurrence keys. A queued invoice
waived whole is retired by a status-guarded `updateMany` inside the reserving
claim, only while never attempted (`PENDING` or `WAITING_PAYMENT`, no
`startedAt`), so a `RUNNING` or `FAILED` create keeps its invoice and the
waiver is reserved against it. The supplementary enqueue refuses a change so
retired under its anchor key, and the create re-asks inside the send gate
(ALP-1125), just before its Xero call, so neither an edit's
after-commit re-enqueue nor an officer's retry raises it.

The M6a door (`postOrganiserExtraReceipts`) reads the booking's owner without
the Booking row lock, as the M4b door does. Member merge takes no `lock(1)` and
never waits for a Payment row, so one can commit beside an earlier call. Before
posting, the door moves any balance a merge left on a former owner for the
payment's later-invoice receipts and their reversals, under either receipt key.
The receipt catch-up's `--execute` makes the same repair through
`postBookingReceipts` under the Payment row alone, without `lock(1)`. It writes
only exact residue transfers, each keyed by its event, so a replay or a race
with the door posts each once.
The group cancel records each child's refund on its payment rows under the
child's claim (global, then the Payment row in `applyLocalRefundAllocation`).
These new sites are registered under `INV-LOCK-003`; no new advisory namespace
is introduced.

Provider execution uses the committed outbox's guarded RUNNING claim and
claim token. Invoice reads, voids, credit creation, allocation and refund-note
settlement run outside database transactions. Refund notes wait for the
matching bank-transfer hand-back's completion; a lost outbox claim cannot save
its outcome. #4655: the created note's record (`recordCreatedOrganiserNote`) is
status-guarded `updateMany`s on the operation row, tried in turn, and takes no
advisory key. It lands on this run's claim, or on a row no claim holds and no
resolve closed - FAILED after a reset, taken back RUNNING under a fresh
`startedAt` in the same write (#4672), or PENDING after a retry - and never on
another claim's RUNNING row or over another note. The executor hands the fresh
claim to the outbox (`onRetake`), whose completion, busy and cooldown
give-backs and failure write are all guarded on it; Resolve
(`claimResolvedInXeroMark`) and Retry (`requeueOutboxRowForRetry`) take only
FAILED or PARTIAL, so they lose to the RUNNING row, and the stale reset still
fails it if the process dies. The reset, requeue, outbox claim and resolve
mark write that row status-guarded too, so whichever commits first wins. A
lost record runs no allocation or payout and writes no failure; its audit row
and alert run after, outside any transaction. #4680: after the record, each
money-moving call (resize, allocation, settlement, refund payment, or a
completion with nothing allocated or paid) is preceded by a plain status-guarded read
of the row on the run's claim (`holdsXeroOperationClaim`: id, RUNNING,
`startedAt`), outside any transaction, taking no advisory key and registering
no lock site (`INV-LOCK-001`..`003` unchanged); a lost claim makes no call and
writes nothing to the row, only the audit row and the once-ever alert claim.
The read narrows, not closes, the window: a reset can commit while the call
it preceded is in flight. This composes with the existing cancel/capture/refund cohort and
with the supplementary-anchor protocol rather than holding a lock across Xero.

### One refund credit note in flight per payment, by claim order (#3880)

A delta refund note sizes itself off the notes already recorded on its payment
and keys its Xero create on the resulting watermark, so two runs that read
before either records get Xero's one deduped note for two refunds. No lock is
held across that Xero call. Instead every run already holds a RUNNING row on
the payment before it reads - the outbox row its worker claimed, or the
operator's `REQUEUE` row - and `assertNoRefundCreditNoteInFlight`
(`xero-refund-note-in-flight.ts`, called by `createXeroCreditNote` in delta
mode) refuses while any other live (younger than the stale threshold)
refund-note create or credit-note requeue on the payment is RUNNING. Each run
commits its claim and then reads, so of two concurrent runs at least one sees
the other; both seeing each other is safe. The refusal is a busy error, and the
outbox and the retry queue return the row to PENDING with the reason kept. It
adds no advisory key and no row lock. Since #3880 a bank-transfer hand-back on
a cancelled booking - a review's, and a `CANCELLED_BOOKING_HAND_BACK` - also
queues its refund note INSIDE the completion transaction: an outbox row insert,
after the completion's
`lock(1)`, its member-ledger key and the `Payment` row
(`lockPaymentForRefundedTotal`), with no provider call. Proven against real
PostgreSQL by `edit-financial-review-cancelled-refund-xero.realdb.test.ts`.

A note whose request the app ended at its time limit stops being in flight with
no answer (ALP-1198, `INV-INT-058`). `assertNoUnansweredRefundNote` refuses the
same way until an officer settles it, and is asked straight after the in-flight
check, so a note that fails between the two is seen by the second. The outbox
asks the same thing at its claim (`findUnansweredCreateHolding`), before its
resolved-sibling read, so a copy whose row is resolved between the two reads
still closes. A group's replacement invoice waits at the same claim for an
earlier one of its settlement: `findEarlierGroupInvoiceSending` (RUNNING) is read
before the unanswered ones, so one that times out between the two is seen by the
second. Only an earlier row holds a later one, so two never wait for each other
while they run. A copy queued after the resolve closes as well
(`findResolvedUnansweredCreate`), since the document found in Xero stands for
every later copy. An applied credit's remainder note is asked about twice by the
allocation that makes it: just before the send, and again when the send fails. Classified under `INV-LOCK-001`: plain reads, no advisory key, no
row lock, no global cohort.

The stale threshold ends that hold, so a row whose note Xero made but whose
record lost its wait (#4656) would stop holding anything back after 15
minutes. Since #4688 (`INV-INT-035`) that record stamps its own row
`REFUND_NOTE_UNRECORDED` and `assertNoUnrecordedRefundNote` (every
`createXeroCreditNote`, any mode) refuses while the payment has such a row
unresolved, at any age, with the same busy error. Classified under
`INV-LOCK-001`: no global cohort, no advisory key, no row lock added. The
stamp is one claim-guarded `updateMany` on the operation row alone (this
run's RUNNING claim, or the FAILED row Mark failed left under it; never a
resolved row or one naming a note), outside the record's transaction - it never takes the
Payment row the record just failed to get, so it cannot add a wait cycle to
`INV-LOCK-002`'s order (Payment, operation row, link). The fence read, like
the in-flight read, holds no lock. The stamp lands as the record gives up,
before its trace; until then the row holds others back only as a live claim.
The fence lifts only through the resolve's own status-guarded claim
(`manuallyResolvedAt`): a resolve recording the note's number claims under
`lock(1)`, then the Payment row, then the row, so the fence lifts in the
commit that records the note and its link, and a create that reads it lifted
reads that coverage too; a plain resolve's row-only mark lifts it with the
row's recorded amount counted as covered (`INV-INT-025`). The fence also
lifts once a live or voided link on the payment records the stamped note
(#4692: another row resolved with it, or a retry recorded it); that link is
written in its writer's own commit, so a create that reads the fence lifted
reads the note's coverage too. A resolve no longer refuses over a PENDING copy
the fence holds; the outbox cancels it at its next claim
(`findResolvedSiblingSince`). A copy claimed in the instant before the mark
commits passes that check, so the create asks it again once the fence reads
lifted (`passUnrecordedRefundNoteFence`): a lifted fence means the mark has
committed, so the copy then closes CANCELLED before any sizing - needed for a
refund request's note, whose plain mark takes no lock and writes no link the
create's coverage read would see. Mark failed and the bulk reset write the row
status-guarded as before, and keep the code; Mark failed's plain write
refuses a stamped row, so a stamp landing after its read is never
overwritten. Proven against real PostgreSQL by
`xero-unrecorded-refund-note-fence.realdb.test.ts`.

### A Xero retry claims the original row it writes (#2262 H3, #3462, #4256, #4259)

A retry that writes the original operation row - the booking invoice replay,
the joining fee invoice replay (#5419),
the PARTIAL invoice payment repair, the PARTIAL and FAILED refund-note
repairs, and the PARTIAL modification credit-note repair (#4259) - first claims it with a status-guarded `updateMany`
(`runWithClaimedOriginal`, `xero-operation-retry.ts`): FAILED/PARTIAL
(PARTIAL only for a PARTIAL repair) -> RUNNING, unresolved and replayable. The
resolve route refuses a RUNNING row, and the mark non-replayable route writes
only onto a FAILED or PARTIAL row (a status-guarded `updateMany`, 409 and no
audit otherwise), so either mark lands before the claim, which then loses with
no write and no Xero call, or is refused. Two retries of one row: one claims,
the other gets 409. The repairs complete onto their claim only
(`completeXeroSyncOperation(claim, ..., { retryClaim: true })`), so one finishing
after an operator's Mark failed writes nothing. A throw gives the row back
guarded on the claim (still RUNNING, still its `startedAt`): FAILED for the
replay, PARTIAL with its payload for a PARTIAL repair. A PARTIAL repair's claim
carries `lastErrorCode = PARTIAL_REPAIR_RUNNING`, so if its process dies the
stale reset and Mark failed return it to PARTIAL rather than FAILED. No
advisory key and no lock is held across the Xero call. The booking invoice
replay hands its claim to `createXeroInvoiceForBooking`, whose completion is
written under it (#4373). A repair whose process died after its payment was recorded is
closed by the next retry from the payment's link (live, this invoice, this
amount), with no second Xero call.
A PARTIAL gap invoice raised by an officer's Retry is repaired from the row it
was queued on (ALP-1119, `INV-PAY-183`): the repair claims the PARTIAL row, and
where the payment must not be recorded it sets the FAILED queued row unpaid with
one status-guarded `updateMany`, under no key.
A retry of a supplementary invoice claims its own RUNNING row before it looks
anything up in Xero, in one short transaction under the keys of every change it
bills, and passes the send gate before every send (ALP-1125; see
[the retry, the late-capture requeue and the send gate](#supplementary-invoice-anchor-an-officers-retry-the-late-capture-requeue-and-the-send-gate-alp-1125)).
For a supplementary invoice create, the mark non-replayable and the resolve route
write under the keys of every change the row bills and look for a retry as their
last step, so a mark and a retry never both stand (ALP-1179; see
[the officer's mark](#supplementary-invoice-anchor-the-officers-mark-alp-1179)).
The modification credit-note repair reads its plan's allocation links only
under the claim, allocates the rest (each allocation's own row and link, as
before), each only after `holdsXeroOperationClaim` reads the claim still held
(as #4680), and completes its row SUCCEEDED onto the claim; it used to leave
the row PARTIAL. While it holds the claim the booking repair tool reports the
note's RUNNING row - a clearing note's, or an edit's (#4757) - and queues no allocation beside it; nor does it offer a PARTIAL row's retry beside an admissible ALLOCATE row in the arm's scope that is in flight, or that is not the note's own attempt (this note, a planned invoice and amount) and is unresolved, or resolved in Xero but naming this note - that row is reported, or retried, first (#4757). Its claim and completion are single-row status-guarded writes:
no advisory key, no booking, capacity, settlement-money or credit-ledger row
(`INV-LOCK-001`; no key or order, `INV-LOCK-002`; no new site, `INV-LOCK-003`).
During a blue/green overlap the old version's stale reset sends a stuck repair
to FAILED, which then needs Resolve in Xero or a by-hand payment check. Proven against real PostgreSQL by
`xero-partial-repair-claim.realdb.test.ts` and
`xero-modification-note-repair-claim.realdb.test.ts`.

### A refund-note repair adopts its pointer only in its won completion (#4279)

The PARTIAL and FAILED refund-note repairs (`repairRefundCreditNoteFollowUpActions`)
make the note the payment's one refund note (`Payment.xeroRefundCreditNoteId`).
They used to write that pointer in an autocommit `payment.update` of their own,
before any Xero call or completion. An inbound void queued on the Payment row
(#4200) committed first and cleared the pointer; the repair's write then landed
over it; a stale reset took the repair's claim; and its refused completion
wrote nothing, so the link normalisation that releases a voided note's pointer
never ran. The payment named a voided note (`INV-ADDPAY-041`) until the job
was finished or resolved by hand (#4161's heal defers while it is open).

Now the completion carries the adoption (`canonicalRefundNote`, set by
`refundCreditNoteCompletion` when asked, never for a refund request's own
note) through both repair arms, directly and through
`finishRefundCreditNoteSettlement`. `completeXeroSyncOperation` hands such a
completion to `completeUnderPaymentRows`
(`xero-payment-first-completion.ts`; #5289 B: also a completion recording a
note's own allocation, below), whose one transaction takes, in order:

1. the Payment row (`lockPaymentForRefundedTotal`, the existing helper and
   site), within `PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`;
2. the operation row, by the retry claim's status-guarded `updateMany`;
3. only on a won claim, the pointer through `adoptCanonicalRefundNote`, which
   re-asks `mayRecordAsCanonicalRefundNote` on this transaction (never a
   per-refund note, #3880, nor one recorded VOIDED or DELETED);
4. the links, as before: a stored void keeps the mirror inactive and releases
   the pointer, its Payment row already this transaction's.

This is the create's record order (`recordCreatedRefundNote`, which now writes
its pointer through the same helper). Nothing waits on the Payment row while
holding the operation row or a link. A refused retry claim writes no pointer
and no link. Only a retry claim's own completion may carry the adoption: one
with an injected `store`, or without `retryClaim`, is refused before any write.
Every other completion keeps its transaction and lock set. The Xero payment
stays outside every transaction. A completion that cannot get the Payment row
in time fails after the payment was sent; the settlement leg still records the
payment's manifest (#4525), and the next retry reads the payment back as
already settled and closes on it with no second payment.

Reconciled with the neighbouring fixes, none of which changes:

- **#4260, the guarded completion.** The adoption rides on its claim: the
  pointer is written only after the status-guarded `updateMany` wins, in the
  same transaction, so a refused completion (`refusedOutcomeWrite`) commits
  neither the pointer nor a link, as it already committed no link.
- **#4235, a statusless link write never reactivates a voided note.** The
  repair's link writes carry no status, so a void stored before them keeps
  the mirror inactive (`keepStoredRefundNoteVoid`), and the adoption's
  re-check refuses a note recorded VOIDED or DELETED before it writes.
- **#4192, the nightly heal of pointers to inactive notes**
  (`findPointedInactiveCancelledMirrors`). It still defers while a credit-note
  job on the payment is open, so it never raced this; after #4279 a lost
  repair leaves no such pointer for it to find.

Classified under `INV-LOCK-001`: no settlement money, booking status or
capacity, so no advisory key. `INV-LOCK-002`: Payment row, operation row,
pointer, link - the create's record's order, and consistent with an explicit
void (#4200) and the enqueue's existing-note branch, which take the Payment row
before their link and no operation row; the #4161 heal takes the link then the
Payment row `NOWAIT` and so defers; a kept void (#4223) tries the Payment row
`SKIP LOCKED`; resolve by hand (#4421) takes `lock(1)` then the Payment row and
never the reverse. `INV-LOCK-003`: no new row-lock statement; the site is
recorded in the advisory-lock guard's inventory and its order pinned there.
Proven against real PostgreSQL by
`xero-refund-repair-lost-claim-void.realdb.test.ts` (it failed before this
change) through the real retry, inbound void and stale reset: lost claims
after VOIDED and DELETED, a lost claim on a live note and its replay, a won
claim after a stored void, Xero answering voided, live adoption, and the
per-refund and refund-request roles.

### A booking edit marks the primary invoice creates before it (#5552, #5603)

A booking edit that asked the member itself (`INV-PAY-163`) marks the earlier
primary invoice creates that can still run `ASKED_BY_EDIT`, after its own
transaction has committed (`markBookingInvoiceCreatesAskedByEdit`), so Xero is
not asked to email them. Two cases mark nothing, so an earlier create stays as it
was and may still have Xero email it: an enqueue that finds the booking's create
resolved by hand in Xero returns before the marking, and an edit saved while the
Xero module is off (or its setting cannot be read) queues and marks nothing.

Each mark is a status-guarded `updateMany` of
`XeroSyncOperation.invoiceEmailDelivery` alone. It takes no advisory key and is
in no tier (`INV-LOCK-001`), so there is no order to compose (`INV-LOCK-002`)
and no site to register (`INV-LOCK-003`). No status, claim or money moves.

| Counterpart writer | Its write | Why the mark holds |
| --- | --- | --- |
| Outbox claim | PENDING -> RUNNING | The mark's compare-and-set on PENDING lands before the claim, or misses and the every-create statement (`markCreatesThatCanRun`) marks the row as it runs. That statement runs either way: a create read as waiting can have failed and been given back before its mark, and another caller's create been inserted, and failed, in between |
| The run's failure, or its give-back | RUNNING -> FAILED or PENDING | One statement covers PENDING, RUNNING and FAILED. If the mark waits on that write, PostgreSQL re-checks its guard on the row as written. If the mark lands first, the outcome never writes the column |
| Officer's Retry, stale reset | FAILED -> RUNNING, RUNNING -> FAILED | Neither writes the column, and the Retry reads it after its claim. The failed creates are marked first, by a statement guarded on FAILED, so a Retry runs unemailed or has claimed already. If it has, the every-create statement marks it as it runs: it matches every create of the invoice, not only the one the edit found. A Retry that claims later still makes the edit's own insert lose, or claims once the edit's own create has failed; the marking runs again after the insert, over every create of the invoice, whatever row the insert was handed |
| An insert by any caller but an edit that asked the member itself (the missing-invoices tool, booking creation, an edit that did not ask) | a new row, on the instruction it was given or inherited before the insert | The edit's create can be queued and fail in between, so the new row holds an instruction from before the edit. After its insert the caller asks whether any other create of the invoice records an edit's ask, not only the newest, and marks its own row, by id, in a status-guarded statement (`markCreateAnEditOvertook`). Only one create may be active, so where the ask is on the edit's own create, that one had ended before this insert and the read sees it |
| The same insert, where the edit reused a create or was handed another caller's | the same | The ask is then only a mark on that create, and may not have committed when the caller reads: the insert and the mark can both be waiting on that create's failure. So the every-create statement is run once more when it marked any. An insert committed before that rerun began is marked by it; one committed after comes after the first mark, so the caller's read sees that |
| The run itself | reads the column when it starts, before it decides the email, and again just before it asks Xero to send it | A mark committed before the last read withholds the email |

Limits. The first three favour the email:

- A mark that commits after the run's last read is too late for that run,
  because no lock is held across a Xero call. The window is longer than one
  request: `callXeroApi` can wait for a rate limit to clear, and retries a
  rate-limited or briefly failing call, without reading the column again. A
  retry of the whole create is still marked.
- If the run's last read fails, it goes on what it read at the start and has
  Xero email the member: withholding there could leave a member nobody asked with
  no email at all. If only the middle read fails, the last can still withhold. If
  the first fails, the create fails before any invoice exists.
- A marking that fails beside a live create, or after the insert, is logged, not
  thrown, so the edit still queues its credit allocation; so is a failed read, or
  mark, after another caller's insert. A create of the invoice may then stay
  unmarked and Xero may email it, on that run or a retry. The log gives the row
  the caller was handed, its status and instruction, and the key all the
  invoice's creates share, and tells the officer to check Xero and give the
  member the net amount. Where only an earlier statement fails, over the failed
  creates or the waiting one, nothing is lost: the every-create statement covers
  both and still runs.
- A marking that fails with no live create is thrown, and the edit queues
  neither a create nor an allocation, as before this change.
- If the process dies between the edit's commit and the mark, there is no mark,
  no create and no allocation, as before this change.

Run against real PostgreSQL by `ib-unlinked-fee-ask.realdb.test.ts`: a create
running at the edit that then fails and is retried; one that succeeds; one whose
failure, or give-back to PENDING, is being written as the mark lands; an older
failed create that a Retry claims as the edit looks, or behind the edit's own;
one inserted on an instruction read before the edit; one inserted while the
edit's mark waits on the reused create's failure; one queued after a newer create
that hides the edit's; one whose caller asked for the email; and a mark that fails
beside a running create. Not every counterpart is the production writer there. In
the being-written case, both older-failed-create cases and the last four, the test
writes by hand whichever of the worker's claim, the run's outcome and the Retry's
claim the case needs. In the inserted-while-waiting case it also holds the edit's
first mark uncommitted until the other caller has looked. In the
hidden-instruction case it also puts back the instruction on the newer create, as
a mark that failed would have left it.

### Two callers on one Xero operation row: guarded outcomes (#4356)

A start that loses the insert race on the one-ACTIVE-row index (#1354) is
handed the winner's row, so two callers make the same keyed Xero call and each
records its outcome on that one row. No lock is held across either call, and
none is added: the outcome writers themselves are status-guarded
(`INV-INT-029`). `failXeroSyncOperation` is always a guarded `updateMany` that
never lands on SUCCEEDED or PARTIAL, and `completeXeroSyncOperation` guards
every outcome but SUCCEEDED the same way (PARTIAL only off SUCCEEDED). A
refused write answers null and raises no repeated-failure alert, so whichever
order the two calls return in, a recorded success stands. The guard composes
with the claim guards above: `retryClaim` still writes onto its own RUNNING
claim only, and no other outcome but SUCCEEDED lands on a repair's claim, which
the PARTIAL repair (`PARTIAL_REPAIR_RUNNING`) and the FAILED refund-note repair
(`REFUND_NOTE_REPAIR_RUNNING`) mark.

Since #4373 every outcome also carries the claim it was made under - the
row's id and the `startedAt` its RUNNING claim was stamped with - from the
start (`startXeroSyncOperation`'s row), the outbox or REQUEUE claim
(`claimXeroSyncOperationToRunning` answers it) or a retry's claim
(`runWithClaimedOriginal`). The writers take it in place of a bare id, so a
call without one does not compile. No outcome, a success included, lands on a
RUNNING row whose `startedAt` is another claim's: after a stale reset or a
failure, the earlier attempt's late outcome is refused on the retry's claim
(null, no link, no alert, an info log), and the row stays RUNNING for the
retry and the booking invoice retry's settle-time fence. A refused SUCCEEDED
or PARTIAL still upserts its `extraLinks` (idempotent) and logs a warning,
leaving the row's status and claim as they are, so a Xero object the earlier
attempt created is recorded even if the retry then fails; a refused FAILED or
CANCELLED writes nothing. The outbox's and the
REQUEUE queue's hand-backs to PENDING are fenced on their own claim the same
way. Two claims of one row share a token only if made in the same
millisecond; a second claim follows the first's failure (after a Xero round
trip, a pre-HTTP cooldown refusal or a CAS requeue) or its stale reset, each
many milliseconds after the first was stamped, so that does not happen. No advisory key, row lock,
schema change or new participant. Proven against real PostgreSQL by
`xero-shared-operation-outcome.realdb.test.ts`.

Since #4673 a failure is narrower still: a FAILED outcome, from either writer,
lands only on a row carrying its own claim's `startedAt`, RUNNING or already
ended FAILED, never on PENDING, WAITING_PAYMENT, SKIPPED or CANCELLED: a
withdrawal (`settleKeptLateCaptureRecordOnApproval`, the kept change receipt's)
cancels a FAILED row keeping its `startedAt`, so a stalled handler's self-fail
would otherwise make a withdrawn row retryable (PR #4687 review). The race it closes: a run stalls, Reset stale
running fails its row, an officer's Retry hands an in-place requeue type (the
organiser adjustment, applied-credit allocation and deallocation, kept late
capture, released change invoice, card receipt, group invoice and its VOIDs,
subscription invoice, and the kept-capture close's requeue) back to PENDING
with `startedAt` cleared, and the stalled run then fails. Its write matches
nothing, so the queued Retry stands; the outbox counts the refusal skipped and
exposes no charge error; the additional-capture refusal stamps its code only
on its own claim's FAILED row and alerts nobody for a refused one. The outbox's
cooldown give-back to PENDING matches only its own claim's RUNNING or FAILED
row, so a stalled run's pre-HTTP refusal never revives a FAILED row a later
claim ended. A claim's own RUNNING row, a repair's marker aside, takes its
failure, so a refusal never strands a row RUNNING. Limit: the membership
cancellation credit note's retry takes no claim and writes under the reset
row's `startedAt`, so a stalled first run's late failure can still replace
that retry's own error. Still no advisory key, row lock, schema change or new
participant: the claim is the row's `startedAt`, compared in the same
status-guarded `updateMany`. Proven by
`xero-late-failure-after-retry.realdb.test.ts`.

Since #4686 a CANCELLED or PARTIAL completion is held to the same rule: it
lands only on its own claim's RUNNING or FAILED row (a PARTIAL also on its own
claim's PARTIAL, two callers sharing the row, #1354), never on the Retry's
PENDING row, a withdrawn CANCELLED one or a row another claim ended. Every
production CANCELLED writer completes its own RUNNING claim (the outbox's,
REQUEUE's or retry's claimed row, or the booking invoice's started row), so
none relied on landing elsewhere; a start handed a queued winner's row
(#1354) now leaves it PENDING, and that queued run makes the same
marked-paid check and cancels itself. A refused PARTIAL's Xero object is not
linked or written over the row: `refusedOutcomeWrite` warns inside the
completion's transaction, and after commit, outside any transaction,
`traceLostClaimPartial` re-reads the row, writes one `xero` audit row per
refused delivery and sends #4374's alert once per object
(`sendAdminAlertOnceEver`), through the late notes' `traceLateXeroObject`;
a PARTIAL (never a SUCCEEDED) naming an unfinished step is traced the same way after a later claim's
RUNNING row refused it, its links recorded in the refused write's own
transaction as before. The trace takes no lock, so it never waits on the
queued run's `lock(1)`.
The group invoice's bound-invoice return (#4710) completes its own claim
SUCCEEDED through the same guarded writer, under the lock-free outbox claim
it already held. Classified
per `INV-LOCK-001`: no global, lodge or member tier, as before - the write
is the same single-row status-guarded `updateMany`, the audit row and the
once-ever alert claim are independent single-row writes that hold no lock
across the email. `INV-LOCK-002`: no new key or order. `INV-LOCK-003`: no new
participant to register. The membership cancellation credit note's limit
above applies to its late PARTIAL too. Proven by the same suite.

### A Xero outbox row back on PENDING, and the stuck-row release: compare-and-sets, no advisory key (#5228)

Every write that puts an outbound row with a queue type back on PENDING goes
through `returnOutboxRowToPending` (`xero-outbox-pending-request.ts`;
`INV-INT-041`): the caller's own status and claim guard, unchanged, narrowed
to the stored request the call read, so the request it leaves (kept, or the
dispatch's queued request written back) is decided against the row as it
stands. The owner's release (`releaseReviewedStuckQueuedRequestRows`,
`xero-stuck-queued-request.ts`) is the same shape the other way: PENDING ->
FAILED, guarded on outbound, PENDING, `startedAt` null, unresolved, and each
row's queue type and stored request as read.

It takes the ids the owner reviewed (#5368). One interactive transaction reads
the releasable rows and refuses, writing nothing, unless they are exactly those
ids; then one `updateMany`, limited to those ids and carrying the guard above
per row, writes them, and the transaction rolls back unless its count is the
number read. The safety comes from that guard and the id limit, not from a
lock or isolation level (READ COMMITTED, no `FOR UPDATE`): a row stranded after
the read is not one of the ids, so the write cannot reach it; a reviewed row a
counterpart writer below changes after the read fails the re-checked guard
(PostgreSQL re-evaluates an `UPDATE`'s `WHERE` on the newest row version), the
count falls short and nothing is released. The transaction makes no provider
call (`INV-LOCK-004`).

Counterpart writers on the same row, each a status-guarded single-row write,
so of any two exactly one wins and the loser writes nothing:

- the outbox claim, PENDING -> RUNNING (`claimXeroSyncOperationToRunning`): a
  release or give-back that loses to it is skipped or reported lost;
- the handler's own outcome (`INV-INT-029`): a give-back matches only this
  claim's RUNNING or self-failed FAILED row, never a later claim's;
- an officer's Resolve (`manuallyResolvedAt`, `INV-INT-025`) and Retry
  (`runWithClaimedOriginal`, and the in-place requeues that are themselves
  through this write): the release and give-backs exclude a resolved row;
- a supplementary Retry's own RUNNING row (ALP-1125), created between a
  handler's FAILED write and the cooldown's give-back: the correlation key's
  one-live-row index refuses the give-back, which is reported lost where it
  holds no caller's transaction, so the row stays FAILED and listed;
- the supplementary restate and the release of a waiting invoice, which
  rewrite a PENDING row's request or status: the stored-request half of the
  compare-and-set loses to the restate, the status half to the release;
- cancels and withdrawals of PENDING rows (`invoice-paid-effects`, the kept
  late-capture withdrawal): status-guarded, so the release skips a cancelled
  row;
- the stale reset, which matches RUNNING only and never writes PENDING.

Classified per `INV-LOCK-001`: no global, lodge or member tier - nothing here
moves a balance, a booking status or capacity; callers that already hold
`lock(1)` or a supplementary anchor key keep them and write through their own
client (`store`). `INV-LOCK-002`: no new key or order. `INV-LOCK-003`: no new
participant to register. Proven against real PostgreSQL by
`xero-pending-request-transitions.realdb.test.ts` and
`xero-stuck-queued-request.realdb.test.ts`; reconciled against #4356, #4373,
#4673, #4686 and #4687, whose claim guards it keeps unchanged, and, for the
reviewed-id release (#5368), against the outbox claim
(`claimXeroSyncOperationToRunning`; only the outbox scan leaves stuck rows out,
by `NAMES_NO_QUEUE_TYPE`, and at the edge the claim's status compare-and-set,
PENDING to RUNNING, and the release's guarded PENDING-to-FAILED `updateMany`
cannot both match one row, so whichever commits second writes nothing and the
release rolls back) and the officer's Retry claim (`runWithClaimedOriginal`,
which claims only FAILED or PARTIAL, so it can only follow a committed
release).

### The Xero token refresh uses a row lease (#3454, #3806)

`xero-token-store.ts` composes no booking, capacity, membership or money
mutation and takes **no advisory lock** (`INV-LOCK-001`). One rotating refresh
token may be spent only once, so a refresh first claims a lease with a
status-guarded `updateMany` on `XeroConnection.refreshInProgressUntil` (`NULL`
or already expired → this claim's deadline). PostgreSQL re-evaluates that
predicate after the row lock, so of two simultaneous claimants exactly one
wins. The loser holds nothing: there is no second row to roll back. It waits
out the lease and re-reads. The Xero call runs outside any transaction
(`INV-INT-003`).

**One lease, on `XeroConnection` (id `default`).** #4407 (merge `aca15561a`)
claimed `XeroToken` and then `XeroConnection`, and a statement trigger kept
the connection in step, so a #3454 colour still refreshing could not split the
token. #4456's re-encrypt fence joined that order (`df40ca756`: an expired
lease is not free). Nothing merged since changed it. This release drops the
table, both functions and the trigger. `INV-LOCK-002` shrinks to the
connection row, then the credential-store write — the same relative order R2
used after its `XeroToken` step. `withCredentialTransaction` is only
`prisma.$transaction` plus cache invalidation; it does not take a lock before
the callback. The `XeroToken` writers leave the inventory (`INV-LOCK-003`).

**The claim takes the lease first and reads the tokens second, in the same
transaction.** The winning `updateMany` holds the connection row until the
claim commits, and every writer of the token set — a connect, a refresh save,
a disconnect, a verify-reset, and the data-key re-encrypt through
`fenceXeroTokenSetRewrite` — takes that row first. So the store copy the claim
then reads is the one that belongs to its lease. A count other than 1 matched
nothing (no row, or a lease still held). Nothing was taken, so there is
nothing to roll back. Reading first and claiming second let a reconnect commit
between the reads, and the refresh then overwrote it (#3454 review).

**Before the Xero call, the refresh proves its save can succeed**
(`assertXeroTokensCanBeStored`: the auth-secret capture gate). Otherwise it
refuses without spending the refresh token.

The save is one short transaction with two fences. The `XeroConnection` update
is guarded on `refreshInProgressUntil` still being at most this claim's
deadline; a count other than 1 throws the lease-lost error and writes nothing,
including the store. When it matches, the lease is cleared and `expiresAt` and
`tenantId` are written, then the store compare-and-sets on the version the
claim read. Release clears `refreshInProgressUntil` only when it is still at
most this claim's deadline. A newer lease is left alone.
`xero-token-credential-store.realdb.test.ts` proves the single claim, the lost
save and that release against real row locks.

**Two connects at the same moment can still commit the connection row from one
grant and the store copy from the other**, because the store write uses
`expect: "any"`. `tokenSetForConnection` reads a tenant disagreement as
reconnect-required. That is the remaining limit. `XeroConnection` is a
singleton, so the old limit of two `XeroToken` rows is gone with the table.

### The data-key re-encrypt joins the row claims and takes no advisory key (#4456)

`pnpm run data-keys:reencrypt` (`data-encryption-reencrypt.ts`) rewrites stored
secrets under the current data key while the app runs. It composes no booking,
capacity, membership or money mutation, so it takes **no advisory lock**
(`INV-LOCK-001`: neither tier applies) and adds no key (`INV-LOCK-002`,
`INV-LOCK-003`: nothing to order or register). Each row is one short
transaction with no provider call, joined to the claim its existing writers
already use:

| Row | Its other writers | How the re-encrypt claims it |
| --- | --- | --- |
| `IntegrationCredential` | admin saves and deletes, verify-resets, the Xero connect, refresh and disconnect | `withCredentialTransaction`, the row read on that transaction, then `expect: version`: the `(ciphertext, iv, authTag)` compare-and-set. A writer that commits first makes it lose (`StaleCredentialWriteError`) |
| the Xero token set (`xero-oauth`/`token-set`) | as above, plus the refresh lease | first `fenceXeroTokenSetRewrite`: the `XeroConnection` row only, guarded on `refreshInProgressUntil` being NULL. Any lease, held or expired, makes it lose; holding that row lock, it makes a new claim queue and then read the moved row |
| `Member.totpSecret` | enrolment, the erasure and retention clears | `updateMany` guarded on the exact value read |
| `TwoFactorRecoveryCode` (retiring a legacy code) | sign-in's use of a code (itself guarded on the hash it matched and `usedAt: null`), replacement, enrolment, erasure | `updateMany` guarded on the hash read and `usedAt: null`. A lost claim means the code was used or replaced meanwhile, so there is nothing left to retire and no retry |

A loser writes nothing and records no audit row. A credential or an
authenticator secret that lost is retried on the next pass (three passes, two
seconds apart); a recovery code that lost is not, for the reason in the table. **Why the Xero fence is needed:** a
refresh reads the version its save compares on, spends the refresh token at
Xero, then saves. A re-encrypt committing in between would make that save
lose with the new token already issued and the old one spent, so the
re-encrypt must not move the row while the lease is held. **Nor while it has
expired** (#4456 review): unlike a claim, which takes an expired lease over by
its own clock, the fence never does, because a refresh stalled past its lease,
or judged by a skewed clock, may still be about to save, and its save matches
only its own lease value. An expired lease is cleared by that refresh's save or
release, or by the next claim; until then the row stays where it is and the
report says to run again. `data-encryption-key-ring.realdb.test.ts` proves it:
with the lease held, and with it expired but its refresh still in flight, the
re-encrypt loses and the refresh saves; queued behind a held `XeroConnection` row
lock in each order, the refresh's save wins and no refresh token is lost.

### The bounce mailbox settings and read position: compare-and-sets, no advisory key (#5517)

Four writers share the `BounceMailboxSettings` singleton (`INV-INT-048`,
`INV-INT-052`): the admin save, the turn-off, a Google or Microsoft sign-in's
finish, and the bounce job. None takes an advisory key (`INV-LOCK-001`; no
key or order, `INV-LOCK-002`; no Tier-2 site, `INV-LOCK-003`). The three
admin writers are ordered by the row lock `lockBounceMailboxSettingsRow`
takes on the settings row before any credential; the job and the other
single-row writes below are compare-and-sets:

- **One order for every admin writer (#5518 review).** A save, a turn-off
  and a sign-in's finish each take the settings row first, before any
  credential row, with `lockBounceMailboxSettingsRow`: one Prisma upsert,
  which PostgreSQL runs as `INSERT ... ON CONFLICT DO UPDATE`, so it locks the
  row whether or not it existed. On a first-ever setup it creates the row; a
  writer racing that creation waits for it to commit or roll back, then
  locks the row it finds. The order "settings row, then credentials" so holds
  on a first setup too, and no two of the three can deadlock. A row the lock
  creates names no mailbox: a save or finish commits it only with a mailbox
  written, and a turn-off deletes it in the same transaction.
- **The admin save** (`saveBounceMailboxSettings`) reads the row, locks it,
  then writes it with one `updateMany` claimed on the host, user name and
  sign-in method it read (all empty when it read no row), in the same
  transaction as the password (`withCredentialTransaction`). A save that read
  the old server and lost to one that moved it, or a first save that lost to
  another first save, matches nothing and throws `BounceMailboxChangedError`
  (409), so the old server never returns beside the new password. Proven in
  one order against real PostgreSQL, behind a held row lock, by
  `bounce-mailbox.realdb.test.ts`.
- **Turning reading off** locks the row, deletes it and then every
  credential in one transaction, so a save or finish racing it either lands
  before it (and is removed) or queues behind it and is refused.
- **The job** writes its outcome with one `updateMany` guarded on the mailbox
  it read as the readers name it: the sign-in method, account and folder,
  and the host only for a password mailbox (a Google or Microsoft mailbox is
  read on the provider's server whatever the row says). A run that read a
  mailbox an admin has since replaced, or switched to another sign-in
  method, records nothing. The read position and the count of mail
  that was not a bounce report move in that same statement, claimed also on
  the position the run started from: of two overlapping runs that read the
  same messages, the second's claim matches nothing, so it records only that
  it checked and nothing is counted twice. It reads the settings and the
  password in one `RepeatableRead` snapshot.
- **A Google or Microsoft sign-in** (#5518, `INV-INT-052`) has two writers.
  The start overwrites one pending-sign-in credential (`any`: a newer start
  replaces an unfinished one) and touches no settings row. The finish, once
  the `state` and administrator match, first rewrites the pending sign-in as
  exchanging, a compare-and-set on the version it read in its own short
  transaction: a second callback for the same code (a reload) loses there
  and makes no provider call. It then makes its provider call, outside any
  transaction, and in one transaction locks the settings row first (above)
  and claims the marked pending sign-in by deleting it on the marked
  version: a newer start, a password save or a turn-off during the exchange
  removed or replaced it, so the loser changes nothing. Only then does it
  write the settings row, the client secret and refresh token, and remove the
  password. A finish that ends unconnected (expired, cancelled, refused,
  unreachable) deletes the pending sign-in on the version it holds, in its
  own transaction, losing quietly to a newer write. Each of these single
  credential writes takes one row lock, so none can deadlock with the
  ordered writers. A password save removes every OAuth secret in its own
  transaction, and its settings claim includes the sign-in method it read.
  The races of a first-ever finish with a save and with a turn-off are
  proven against real PostgreSQL by `bounce-mailbox.realdb.test.ts`.
- **Cancelling a dropped Google grant** (ALP-1172, `INV-INT-056`) adds no
  lock. The save, turn-off or finish reads the refresh token in its own
  transaction, after the settings row's lock and before it deletes the
  secrets, and asks Google only once that has committed, holding nothing. Of
  two turn-offs at once the second finds no Google mailbox, so Google is asked
  once. The job's refresh takes no settings lock: a token it stores before the
  deletion is deleted with the rest, and a later store loses its version
  claim, so nothing is left. Both are proven against real PostgreSQL by
  `bounce-mailbox.realdb.test.ts`.
- **A replaced refresh token** (Microsoft gives a new one on every refresh)
  is stored by the job with a compare-and-set on the version of the token it
  spent, outside any other transaction and after the provider call; if a
  sign-in or turn-off moved the token first, the job's write loses and
  changes nothing, and that run reads nothing with the old grant.
- **A mailbox bounce** is one short transaction in `applyDeliveryFeedback`
  (`INV-INT-044`): the status-guarded update of the one `EmailLog` row to
  `BOUNCED` is the claim, and the address's `EmailSuppression` row is written
  only when that update moved the row. Two runs reading one report queue on
  the email's row; the second re-checks the status, moves nothing and writes
  no suppression, so the unique address is not written twice. Row order is
  always the email, then the suppression; no provider call is inside. An SES
  report, which names no row in advance, keeps its own order (the
  suppression, then the guarded mark) outside a transaction. **Stated
  limit:** two different emails to one address bouncing at the same instant,
  or an SES report and a mailbox report writing an address's first
  suppression together, can still meet on the unique address; the loser's
  transaction rolls back whole and its report is read again on the next run.
  The overlap is proven against real PostgreSQL, behind a held row lock and
  unforced, by `bounce-mailbox.realdb.test.ts`.

### Stripe balance evidence and the clearing report: no lock, the primary key and a guarded status (#5069)

The payments cron's `stripe-balance-evidence` sweep (`syncStripeBalanceEvidence`,
also run by `member-money:stripe-evidence --since`) is lock-free
(`INV-LOCK-001`: no booking lifecycle, settlement money, capacity or
member-night state is read or written, so no `lock(1)`, lodge or member key;
`INV-LOCK-002`: no key, so no order; `INV-LOCK-003`: no new row-lock
statement):

- **Stripe first.** Every Stripe read happens before the first write, and the
  sweep opens no interactive transaction, so no provider call sits in one.
- **Evidence rows** (`StripeBalanceTransactionEvidence`) are insert-only:
  `createMany` with `skipDuplicates`. The primary key is Stripe's id, so a
  transaction read twice, or by two sweeps racing, is stored once. They are
  never locked: `SELECT FOR UPDATE` needs the UPDATE privilege the table does
  not grant.
- **Payout heads** (`StripePayout`) are inserted the same way, then a status
  Stripe has moved on is claimed with `updateMany` on the status the sweep
  read (`claimPayoutStatus`). A claim another sweep won first matches nothing
  and has no side effect; a status only moves forward
  ([`STATE_MACHINES.md`](STATE_MACHINES.md#stripe-payout-head-lifecycle-5069)).

The clearing report (`member-money:stripe-clearing`) writes nothing: it reads
each payout's composition from Stripe first, then one `READ ONLY`
`RepeatableRead` snapshot of the evidence, the payout heads, the journal's
Stripe clearing legs, and whether any input-GST leg is posted. All proven against real PostgreSQL by
`stripe-balance-evidence-sync.realdb.test.ts` and
`stripe-clearing-report.realdb.test.ts`.

**The fee and payout postings (#4520, M8 PR 2)** are lock-free too. The
payments cron's `stripe-provider-postings` task (`postStripeProviderFacts`)
reads its candidates outside any transaction, then posts each R16 or R17 in its
own short `prisma.$transaction` through `postMemberMoneyEvent`, with no Stripe
call. `INV-LOCK-001`: the batches touch no booking, capacity, member-night or
credit state and carry no revenue component, so no `lock(1)`, lodge or member
key. `INV-LOCK-002`: no key, so no order. `INV-LOCK-003`: no new row-lock
statement. The claim is the unique event key per balance transaction
(`stripe-fee:<txn>`, `stripe-payout:<txn>`, `stripe-payout-return:<txn>`): an
identical replay returns the posted batch with `replayed: true`. A racing run
that loses the insert waits in `createMany` (`skipDuplicates`) and then replays
the same way, so both runs can succeed. A run counts a fact as posted only when
`replayed` is false, and the event still exists once. The existence checks (an R06 or R12 before a fee, an R17 before its
return) read committed, immutable events, so a lost race only defers a posting
to the next run. Neighbours reconciled: #5767 (the sweep this reads), M4b #4791
(R06), M4c #4820 (R12), M4d #4998. Proven by
`stripe-provider-postings.realdb.test.ts`.

The fee-tax treatment on the same settings row (`saveStripeFeeTaxTreatment`,
Finance → GST) is a lock-free serializable upsert of `feeTaxTreatment` only.
It never sets `enabled` and writes no journal line. While that row is already
enabled, saving input GST is refused unless the request confirms the previous
version has drained; the save re-reads `enabled` inside the transaction. The cron reads that column
and the GST schedule once, before any fact's transaction, so a save during a
run applies on the next run. Under input GST, a fee whose own date falls in an
unregistered period is posted with the tax still on the fee. An unreadable GST
schedule refuses a fee fact only; a payout and a payout return still post.
Already-posted fees are not candidates and are not rewritten.

**The Xero fee and payout poster (#4997, `INV-INT-053`)** is lock-free as well.
The payments cron's `stripe-xero-postings` task (`enqueueStripeXeroPostings`)
reads its candidates outside any transaction, then for each fact opens one short
`prisma.$transaction` that inserts the outbox operation (`PENDING`) and the
insert-only `StripeXeroPosting` row with `createMany` (`skipDuplicates`). The
row's unique (kind, Stripe id) key is the claim: a racing or repeated pass
inserts nothing and throws inside its transaction, rolling its operation back;
the operation's partial unique index on an active correlation key can refuse
the race first, with the same answer. `INV-LOCK-001`: no booking, capacity,
member-night, credit or settlement state is touched, so no `lock(1)`, lodge or
member key. `INV-LOCK-002`: no key, so no order. `INV-LOCK-003`: no new
row-lock statement. A return is queued only once its payout's transfer
operation is `SUCCEEDED`, a terminal status, and its failure evidence is
immutable, so no payout-head `FOR UPDATE` is needed. The handler
(`runStripeXeroPostingOperation`) runs after the outbox's status-guarded claim,
records the date it is about to send under with an `updateMany` on its own
`RUNNING` claim (a lost claim sends nothing), calls Xero outside any
transaction, re-reads the payout status and the switch after the claim, and
writes every outcome under that claim (`INV-INT-029`). Switch-off against send:
a run that claimed before the switch-off sends; one claimed after cancels,
unless an earlier run recorded a send whose answer was lost, when it looks the
reference up first and adopts what Xero holds (the same holds for a payout
Stripe failed after a lost reply). A pass queues no fee while 200 fee
operations are `PENDING`, and no transfer while 200 transfer operations are (a
plain count per kind, no lock: an overshoot is at most one pass's limit).
Retry against Resolve in Xero on a held payout: the existing guarded Retry and
resolve claims (`manuallyResolvedAt: null`) decide. Neighbours reconciled: M8's
sweep and payout-head status writer (#5767) feed it and do not change; #5777
and #5792 (the fee-tax setting it reads); PR 1 of #4997 (#5798, the wrapper).
Proven by `xero-stripe-provider-postings.realdb.test.ts`.

**Its settings writer (`saveStripeXeroPostingSettings`, #4997 PR 2b)** is
lock-free too: the only writer of the one `StripeXeroPostingSettings` row.
`INV-LOCK-001`: it touches no booking, capacity, member-night, credit or
settlement state, so no `lock(1)`, lodge or member key; `INV-LOCK-002`: no
key, so no order; `INV-LOCK-003`: no new row-lock statement. Every Xero read
(the scope grant, chart, contact, tax settings, lock date) and the preview's
candidate read run before the transaction (`INV-LOCK-004`). A save names the settings its screen read, and one over anything else answers
409, so a screen left open never undoes a later save. The write is one
serializable transaction that re-reads the row, refuses with 409 when it is
not the row the checks were made against, then upserts it and inserts the
audit row; of two racing saves one is saved and the other answers 409, or
503 when the database refuses the write as contended
(`isSingletonUpsertContention`), never a blend. The preview's digest is a compare, not a claim:
a fee that arrives after it only joins what the next pass queues. Against the
poster: the claim's insert and key are unchanged from PR 2a. The switch is
read only through `readStripeXeroPostingSwitch` (which also answers off until
the capture release): by the enqueue pass at its start, again inside each
claim's transaction (a plain read, no row lock), and by the handler after it
claims each operation, before any send. A claim that finds posting off, or the
fact before a later start date (`stripeXeroCancelReason`, the handler's rule),
throws inside its transaction, so nothing of it commits, and ends the pass. So
a switch-off saved mid-pass queues nothing more; one committed between a
claim's read and its commit leaves that one operation queued, as if queued a
moment earlier, and the handler cancels it. A switch-off saved mid-run stops
the next send, and a start date saved mid-run is picked up by the next pass. Neighbours reconciled: #5834 (PR 2a, the poster and its
tables), #5792 (`saveStripeFeeTaxTreatment`, a different row). Proven by
`stripe-xero-posting-settings.test.ts` and
`xero-stripe-provider-postings.realdb.test.ts`.

## The lock families

### Every lock family, in one table

All keys below are the argument(s) to `pg_advisory_xact_lock`. Two-argument keys
use `(namespace, subject)`; single-argument keys hash a descriptive string or
are the literal `1`.

| Lock | Key | Helper / where | Tier | Serialises |
| --- | --- | --- | --- | --- |
| **Global booking / money** | `1` (literal) | inline `tx.$executeRaw` and, fail-fast, `tryAcquireGlobalLock` (`global-lock-held.ts`) | 2 | Booking-status + money side effects that must exclude across the whole booking regardless of lodge: cancel, capture/settle, hold-release, group-settlement reaper/settle/refund/organiser-cancel, refunds, credit restore; plus bed-allocation inventory/placement/move/range/auto/approval/removal writers that must serialize with lifecycle prune; and, since #2698, the hut-leader ACCEPT path only — a custodian bed hold the officer has explicitly accepted narrowing an existing whole-lodge hold, which must exclude that hold's release (`INV-CAP-038`). Gated on the acceptance AND on a bed being involved, so a bedless write cannot take the club-wide key by asserting a flag. The hut-leader routes are otherwise not in this cohort: the detect-and-refuse path writes nothing and takes the per-lodge key alone. Member merge is the one bed-allocation writer that deliberately does NOT take this key — see "Merge joins the bed-allocation cohort" (#2595). |
| **Per-lodge capacity** | `hashtextextended(<lodgeId>, 0)` | `acquireLodgeCapacityLock(tx, lodgeId)` and, fail-fast, `tryAcquireLodgeCapacityLock` (`lodge-capacity-lock.ts`; the blocking form is re-exported by `capacity.ts`) | 1 | Capacity claims/checks and bed-allocation mutations for one lodge; booking admission versus lodge deactivation; hut-leader overlap, optional bed-hold writes and assignment DELETE (#2698: removing a custodian hold widens every overlapping whole-lodge hold's represented set); roster eligibility snapshots; and direct or config-transfer chore-template changes, which serialize active-template validation for that lodge. |
| **Per-member night footprint** | `hashtext("booking-member-night"), hashtext(<memberId>)` | `lockBookingMemberNights(tx, guests)` (`booking-member-night-conflicts.ts`) | cross-lodge | Serialises the person-night guard ACROSS lodges (see below). |
| **Per-trip hosting coverage** | `hashtext("hosting-coverage-group"), hashtext(<GroupBooking.id>)` | `lockHostingCoverageGroup` / `lockHostingCoverageGroups`, with `tryLockHostingCoverageGroup(s)` tried first (`adult-member-hosting-coverage-lock.ts`) | cross-account | Serialises `SAME_GROUP_TRIP` coverage (#3039, epic #2943). The owner key cannot do this job: it is `Booking.memberId`, the DEPENDENT's own account, while every Group Trip source belongs to somebody else — so two writers changing two bookings in one trip hold two DIFFERENT owner keys and are not serialised at all. Not the lodge key either: one lodge holds many unrelated trips. Taken immediately BEFORE the sorted owner keys, because the trip's membership is what decides which owners the reconciliation fan-out will name. Several trips are taken in sorted order, and EVERY acquisition is tried with `pg_try_advisory_xact_lock` before the blocking form — one transaction can discover two trip keys (a booking in one trip whose same-owner dependent sits in another), so sorting within a call cannot order keys discovered in two, and a conflict rolls the whole outer transaction back with the stable `HOSTING_COVERAGE_PARTICIPANT_RETRY` 409 rather than waiting inside a booking transaction. Taken only where the lodge has `SAME_GROUP_TRIP` enabled AND the booking is in a trip. |
| **Per-owner hosting coverage** | `hashtext("hosting-coverage-owner"), hashtext(<Booking.memberId>)` | `lockHostingCoverageOwner` / `lockHostingCoverageOwners` (`adult-member-hosting-coverage-lock.ts`) | cross-booking | Serialises `SAME_BOOKING_OWNER` coverage (#2576 §9): one booking's compliance depends on another booking of the SAME owner, so the key remains authoritative even though #2600 made allocation-participating confirmation and cancellation compose global → lodge. Taken LAST among the application lock families a caller composes, EXCEPT that since #3039 the per-TRIP hosting coverage key above sits immediately before it — so it is the second of the last two rather than the last. Roster-aware modification paths take global → lodge → roster-date → any applicable member keys → sorted queue-participant `Member FOR KEY SHARE NOWAIT` rows → coverage-group → coverage-owner; queued incident reconciliation takes hosting policy-set → sorted claimed member-lifecycle keys → sorted claimed `Member FOR KEY SHARE` rows → coverage-group (only where the reconciled booking is in a Group Trip at a lodge with `SAME_GROUP_TRIP` on; the evaluator takes it fail-fast before it reads a sibling as cover) → coverage-owner. Paths that do not use roster or member keys omit those tiers. Ordinary producers try sorted owner keys before re-entering the blocking helper, while merge takes its sorted owner keys only after it holds its participant rows `FOR UPDATE` (taken all at once, never holding one while waiting for another, #4855). The key is taken only when the lodge actually has the scope enabled. |
| **Per-member credit ledger** | `hashtext("member-credit-ledger"), hashtext(<memberId>)` | `lockMemberCreditLedger(memberId, tx)` (derived only in `member-credit-ledger-lock.ts`, re-exported by `member-credit.ts`) | — | The member-money journal store asserts it, without taking it, for each member a batch's credit legs name, before the lot caps and the first write (`assertMemberCreditLedgerLockHeld`, #4517 M5a, `INV-MONEY-054`; M5b's doors post under the key the caller already holds. The date-change, guest-removal and batch edit doors take the booking owner's key (`lockBookingOwnerCreditLedger`) after `lock(1)`, the lodge, roster-date and member-night keys (the date change's member-night guard; the other two take none) and before `applyPaymentAdjustments` or any `Payment` write, and the `EDIT_FINANCIAL_REVIEW` completion takes it after `lock(1)` and the booking row, before its claim and any `Payment` row: member key, then the Payment row, as credit-note repairs order them. `createBookingModificationCredit` re-enters it at the start of its own transaction. The three R01 posters take it when they post that booking's unjournaled applications, global then lodge then member; the group settlement takes every child's members once, sorted, before the first child's R01 (`lockUnjournaledCreditApplicationMembers`)). A member's credit-ledger balance operations (including the #5527 receipt stamp before its document key, the #5527 receipt recovery's claim and its record-again or withdrawal transaction (`recoverOwnMoneyReceipt`, this key alone, outside every Xero call), spend, negative-adjustment validation, orphan-restore repair, every applied-credit restore (`restoreCreditFromBooking`, taken inside the caller's transaction after its `lock(1)` and lodge locks, #3792), the Xero inbound applied-credit repair, and the F20 pre-payment-reduction applied-credit clamp `clampAppliedCreditToBookingPrice`, taken inside the modification transaction only when the booking carries applied credit, through its give-back `giveBackAppliedCredit`, which a credit-paid booking's review share also goes through (#3791), taken inside an `EDIT_FINANCIAL_REVIEW` completion after its `lock(1)`, its claim and its re-price, only on the account-credit route with no captured payment, and by a paid booking's price reduction (#3809, `giveBackPaidReductionCredit`), taken inside the batch, date-change and guest-removal transactions (the consent decline and expiry included) in `applyPaymentAdjustments`, after `lock(1)`, the lodge key and any roster-date keys and before any `Payment` row write, only on a PAID or COMPLETED booking with credit applied and a reduction the captured money's basis cannot return, and the #2265 stored-election consumption `consumeStoredCreditElection`, taken inside the `create-payment-intent` pay transaction and the Internet Banking switch transaction only when the booking carries an outstanding election)., and the member whole-lodge approval's credit application (`approveMemberWholeLodgeRequest`, #4019: `applyCreditToBooking` under this lock inside the approval transaction after its `lock(1)` and lodge key and BEFORE the adult-member-hosting reconcile that may take Member rows and the coverage keys), and the opening-credit batch's post and reversal (#4988, `INV-PAY-162`: every member's key, sorted, through `lockMemberCreditLedgers`, inside the batch transaction: the post before the batch row's claim, so it counts the members' deductions under the keys, the reversal before its `reversedAt` claim, so it reads the lots and re-checks spend under the keys; no global or lodge key), and an officer's credit deduction and its Xero correction (#5241, `INV-INT-045`: the approval reserves the cents under this key after the request's status-guarded `updateMany` (`reserveNotedCreditDeduction`); the outbox handler takes it, outside any Xero call, to set its "a write may have landed" fence, to record each corrected line, and for the guarded RESERVED -> COMPLETED claim, each time reading the holder again under the key and, when a member merge moved the correction, ending that transaction with nothing written and starting another on the new holder's key, three transactions at most (ALP-1206); the cancel takes it, reads the holder again and refuses if it moved, for the operation's PENDING/FAILED -> CANCELLED claim and the guarded RESERVED -> CANCELLED claim before writing the restore rows; the outside-spend mirror and the spent-outside converge skip a note while its correction is RESERVED; no global or lodge key; a deduction naming a duplicate (ALP-1205, `INV-PAY-187`) also takes the key of the grant's member, both sorted, through `lockMemberCreditLedgers`, at request and approval), and overpayment-backed credit (#5204, `INV-PAY-167`: the plan and the hand-back write a slice under the key their transaction already holds; the return's guarded clear takes this key alone, after its Xero calls). #4517 M5c posts the approval's grant or deduction, the deduction cancel's reversals, the own-money withdrawal's reversal, the converge's give-back and write-down, the mirror's write-down and undo, and the inbound repair's application or give-back under the key each already holds, before any `Payment` write. Member merge alone takes it through `tryLockMemberCreditLedgers` (both members, sorted, never waiting; see "M5c credit writers and member merge's credit transfer"). |
| **Per-document cash credit** | `hashtext("xero-cash-credit-document"), hashtext(<XeroCashCredit.id>)` | `lockXeroCashCreditDocument(tx, id)` (`xero-cash-credit-conversion.ts`) | — | #5204, `INV-PAY-173`: the approval of a conversion of one Xero overpayment or prepayment into credit, so two approvals cannot both fit under one balance. #5527, `INV-PAY-174`: the stamp of the app's own receipt on its lot. #5682, `INV-PAY-187`: the approval of a mark that an overlap was sorted in Xero, and (ALP-1205) of a deduction that names the duplicate it is for. Each takes it last, after `lockMemberCreditLedger(memberId)`; nothing else takes it. [Conversion](#converting-an-overpayment-into-credit-the-member-key-then-the-documents-key-5204), [receipt](#a-members-own-money-as-a-xero-receipt-the-owners-key-then-the-documents-key-5527), [mark](#marking-an-overlap-as-sorted-in-xero-the-member-key-then-the-documents-key-5682), [named deduction](#deducting-a-duplicate-by-name-both-members-keys-then-the-documents-key-5682). |
| **Member lifecycle** | `hashtext("member-lifecycle:<memberId>")` | inline (`member-lifecycle-actions.ts`, `app/api/admin/deletion-requests/[id]/route.ts`, `nomination.ts` approval mapping, `admin-family-group-requests-service.ts`, `member-merge.ts`, `adult-member-hosting-coverage-drain.ts`); `member-unarchive.ts` through `acquireMemberLifecycleLocks` | — | Archive/delete of one member; a Full Admin's unarchive of one member (#5540: this key alone, then a re-read and a claim guarded on `archivedAt`, so it serialises with archive approval and with merge and account deletion of the same member); account-deletion approval (the #1756 partner-share prefix — global cohort `lock(1)` + every affected lodge, sorted — and only then member lifecycle → shared standing-subject `Member FOR UPDATE NOWAIT` → exact queue-participant `Member FOR KEY SHARE NOWAIT` rows → coverage-owner before deactivation and guest unlink); overwrite of one member by application-approval mapping (E10, #1936); linking/removing one member into/from a family group on admin request review; **member merge** (dual-lock on master + loser, E11 #1937, see below — merge takes the merge-only partner-share prefix, so every affected lodge key is held BEFORE this tier while the global cohort key is deliberately NOT taken at all, and the two `member-partner-link:` keys immediately AFTER it, #2595); and the queue-drain handshake that prevents a claimed hosting item from using identities while merge re-points them. |
| **Membership application** | `hashtext(<application key>)` | `membershipApplicationLockKey` (`nomination.ts`) | — | State transitions of one membership application. |
| **Membership applicant** | `hashtext(<applicant-email key>)` | `membershipApplicationApplicantLockKey` (`nomination.ts`) | — | Per-email applicant dedup at submit time. |
| **Roster-date writers** | `hashtext("roster:<date>")` | `lockRosterDate(tx, date)` / sorted `lockRosterDates(tx, dates)` (`roster-lock.ts`) | date | Serialises whole-roster save/regenerate/confirm/auto-suggest, kiosk confirm and complete/uncomplete, and booking/guest cleanup that can remove suggested rows for the same lodge night. |
| **Config-transfer import** | `hashtext("config-transfer-import")` | `acquireConfigImportLock(tx)` (`config-transfer-lock.ts`) | — | Single-flights configuration-bundle apply and excludes lodge identity mutations while an import resolves bundle slugs to immutable lodge ids. A lodge update/deactivation then takes its immutable target-lodge capacity key before re-reading the lodge and active-lodge/dependency predicates. The Xero account mapping save (`saveXeroAccountMappings`, #5391) takes it alone, so its Opening Credits shared-account check and its writes cannot interleave with another save or with an import's Xero category: [the account mapping save](#the-xero-account-mapping-save-takes-the-config-import-key-5391). |
| **Minimum-stay policy set** | `hashtext("minimum-stay-policy-set")` | `lockMinimumStayPolicySet(tx)` (`minimum-stay-policy-set.ts`) plus the migration's `MinimumStayPolicy_lock_set` statement trigger | policy config | Serialises every live CRUD and config-transfer replacement across the small club/lodge policy set. The database trigger puts draining old-colour DML behind the exact same key before any tuple lock. |
| **Adult-member hosting policy set** | `hashtext("adult-member-hosting-policy-set")` | `lockAdultMemberHostingPolicySet(tx)` / `tryLockAdultMemberHostingPolicySet(tx)` (`adult-member-hosting-policy-set.ts`) plus the migration's `AdultMemberHostingPolicy_lock_set` statement trigger | policy config | Serialises the admin write route and the config-transfer replacement over the one club row plus one row per lodge (#2364), fences the drain's policy read before incident reconciliation, and excludes member merge while policy reconciliation enumerates bookings and inserts queue rows. The #5572 after-deploy re-queue (`requeueReviewOnlyGroupTripCoverage`) takes this key alone, blocking, for the same enumerate-and-insert, so it adds no order. Unlike its minimum-stay sibling the trigger is NOT a blue/green drain boundary — the table did not exist before its own migration, so no old colour writes it — it is there so advisory-before-tuple order holds for every writer, operator psql included. Policy writers and merge take the blocking form. The drain takes the fail-fast form, releases a contended exact queue claim without consuming an attempt, and otherwise composes policy-set → sorted member-lifecycle → sorted `Member FOR KEY SHARE` rows → coverage-owner. |
| **Membership subscription billing** | `hashtext("membership-subscription-billing:<seasonYear>")`, minted once in `lockSubscriptionBillingSeason` (`subscription-billing-season-lock.ts`) | `confirmSubscriptionBillingPreview`, `reconcileSubscriptionBillingExceptions` (`membership-subscription-billing.ts`); `clearStaleNotRequiredRows` (`member-subscription-defaults.ts`, #5190), called by the membership-lockout-settings `PUT` and after a config import commits; `flushMemberSubscriptionHistory` (`xero-membership-sync.ts`, ALP-1253), run when a member's Xero contact is linked, pushed or unlinked | — | Annual/approval charge snapshot creation for one membership year; the #2148 refresh-reconciliation holds the same key so exception auto-resolution serialises with confirm and never resolves rows a concurrent confirm is regenerating. The refresh waits with the waiter budget (`SUBSCRIPTION_BILLING_SEASON_WAITER_TIMEOUT_MS`, #5458), which outlasts a confirm's whole hold; a refresh that still loses the wait (P2028/P2034) wrote nothing, and the route answers 503 with a retry message. A confirm queued behind a refresh's whole-club preview can run out of its own budget the same way, and the route answers that confirm with the same 503 (only the confirm transaction is mapped, never the enqueue after its charges commit). Its whole-club preview stays inside the key, because its fingerprints decide which OPEN rows resolve. `subscription-billing-role-default-and-refresh.realdb.test.ts` proves a refresh queued past Prisma's default 5 s completes once the holder commits. The #5190 liability clear-up holds it too, as a single-lock holder: the settings `PUT` takes it first, then upserts the club's liability rule, then flips the season's untouched `NOT_REQUIRED` rows whose member now owes, all in one transaction, so a confirm (which reads the rule inside the key) sees the rule and the rows from before the save or after it, never half of each. The `PUT` resolves that season before the transaction under the year-end the save leaves in effect (`clubCurrentSeasonUnderOverride`, ALP-1037) and hands the clear-up that season and month as values (nothing under the key re-reads the month), so a save that moves the override locks and clears the club's new current season, never the one it moves out of. The config import runs the clear-up in its own transaction after the import commits, so the config-transfer lock and this key never nest. The clear-up takes the liability-rule key (next row) exclusive after this key; the settings `PUT` takes no rule key of its own, so it reaches the rule key only inside the clear-up, after its upsert; nothing takes this key after the rule key. The seasonal-assignment reconcile does NOT take this key (#5190 review): its callers hold `lock(1)`, lodge and member keys, and waiting here would stall every global-cohort writer behind a running confirm. `subscription-liability-opt-in.realdb.test.ts` proves both orders of confirm against the settings save and that the clear-up moves only untouched rows, on real PostgreSQL. The clear-up's write is one status-guarded `updateMany` (no invoice, no manual mark, no active coverage claim — so a `NO_INVOICE` fee's claim is never cleared), and a second run matches nothing. The ALP-1253 flush deletes a member's unbilled subscription rows, so it takes the key of every season the member has a row for, oldest season first, before any other lock, and only then reads which rows are unbilled. A confirm therefore charges a row wholly before the flush, which then keeps it, or wholly after, on a new row. It must precede the flush's hosting `Member FOR UPDATE NOWAIT`, because a running confirm holds a share lock on the members it bills. A confirm of a season the member has no row for yet is not waited for, so that NOWAIT can still refuse the flush, which writes nothing and is reported for retry, as before. While the flush waits for one season it holds the older ones, so a confirm of an older season can run out of budget behind it, with the same 503. The flush waits with the same waiter budget and holds no `lock(1)`, lodge or member key. `subscription-flush-confirm-races.realdb.test.ts` proves both orders. A Xero membership check (`xero-membership-sync.ts`), an officer's manual paid mark, the seasonal-assignment reconcile, a void release, the invoice worker, close-as-already-paid and a member merge write season rows without this key, so one can add or change a member's row after the confirm's preview inside the key. The confirm finds or adds each billed member's row with `ensureMemberSeasonSubscription` (`member-season-subscription.ts`, ALP-1263): one `INSERT ... ON CONFLICT DO NOTHING`, which waits for a writer still adding or changing that row and then reads the row it saved, never an empty-update `upsert`, whose separate read and insert failed the whole confirm on the row's unique key. A row found PAID or on a Xero invoice, with no active claim, refuses the whole confirm with the existing "Billing preview changed" answer, as it would had the row committed before that preview. Any other row is billed. For a member who owes nothing it adds only a missing row and never waits on one already there. The age-up writer (`subscription-age-up-billing.ts`) keeps its `upsert`: it runs after the billing loop, and only for a member whose season charge already exists or was just written, so their row is already there. A member merge can still deadlock with a confirm that bills the duplicate, or that adds a missing row for the member being kept: it takes the duplicate's season row, then their billing exceptions, which the confirm resolves first; PostgreSQL stops one, which saves nothing. The read takes no row lock: a mark or link that lands after it is the ordinary order of billed first, then paid. The same suite proves the found, waited-for and refused rows; the age-up and merge points come from reading the code. An invoice can also reach a member of a billed family whom the charge does NOT cover, so their row is never among those the confirm finds or adds. Just before each per-family charge is written the confirm therefore asks the preview's own family rule again for that one family (`isFamilyStillClear`, `subscription-family-invoice-holds.ts`, ALP-1303): is there an active marker, a live invoice that holds the family, or an active family claim that this confirm did not write itself? Any of them, or a difference invoice this charge should have been shown with a warning beside, refuses the whole confirm with the same answer. So does a member a closed charge covered for the family (#4110) whose subscription has become settled, or stopped being, since the rebuilt preview read it: whether the family is billed again turns on that, so the preview is asked again rather than the rule being copied. These are plain reads that lock nothing. Each check narrows its own gap, from the rebuilt preview to that check. A change that commits after its check can still be missed until the confirm commits. For example, a marker can arrive after the marker check but before the invoice check. In a run over the whole club that is still the rest of the run for a family billed early. The suite proves the refusals, and an invoice saved between the read and the charge insert being missed. The #2161 operator family-marker writers (MARK/UNMARK on the subscription-billing route) deliberately take **no** advisory lock: they only insert/release a `FamilyGroupSeasonInvoiceMarker` row (single-active enforced by a partial unique index, so a concurrent double-mark is a benign no-op), and confirm re-derives suppression from the live marker rows under this same lock inside its transaction, so a mark that commits before the in-tx re-preview changes the confirmation token, and a mark saved after that preview but before the family’s marker check is caught there (ALP-1303, above). A mark that commits after that read is not seen: the family is billed and the marker is redundant, because the new charge's own coverage holds the family. The #4098 close-as-already-paid writer (`closeAlreadyPaidSubscriptionCharge`, `membership-subscription-charge-close.ts`) also takes **no** advisory lock, like the #2147 void release it mirrors: in one transaction it claims the charge with a status-guarded `updateMany` (`CONFLICT` + `SUBSCRIPTION_ALREADY_PAID` + no invoice), then re-checks PAID in the `WHERE` of the subscription write that bumps `voidGeneration` (a short count rolls back), then releases the coverage claims. It refuses while an invoice operation for the charge is queued or running, which covers an old pod's worker during a rollout. It does not rely on that refusal against a new worker: every charge-status write in the invoice pipeline (`liveChargeWhere` in `subscription-charge-already-paid.ts`, shared by the enqueue, the worker and the outbox failure handler) matches only live charges, so a worker whose Xero call was in flight when the close landed loses its `INVOICE_CREATED` write, links and emails nothing, and leaves `STRAY_INVOICE_AFTER_CLOSE` on the closed charge naming the invoice to void, written in the same transaction as the lost claim (only when that attempt raised or adopted the invoice; a voided charge or a resumed invoice just finishes as skipped). A concurrent close loses the claim and reads the charge closed; a manual reversal committing first rolls it back; the members are PAID, so a concurrent confirm never bills them either way. A later re-bill of a closed or voided family (#4110) runs inside confirm under this season key, and the family/type/season partial unique index (live charges only) still refuses a second LIVE family charge if two confirms ever raced past it. |
| **Subscription liability rule** | `hashtext("membership-subscription-liability-rule")`, one key for the club, minted once in `subscription-liability-rule-lock.ts` | SHARED (`pg_advisory_xact_lock_shared`): `reconcileSeasonSubscriptionForAssignment` (`member-subscription-defaults.ts`), inside the seasonal-assignment save and roll-forward transactions. EXCLUSIVE: `clearStaleNotRequiredRows`, run by `saveLockoutSettings` (`subscription-liability-settings-write.ts`) after its settings upsert and by the config import after it commits | — | #5190: orders a reader of the club's liability rule that rewrites a `NOT_REQUIRED` season row against a writer of that rule. A reconcile runs wholly before an opt-in's clear-up (which then sees its row) or wholly after it (and reads the chosen rule), never leaving a stale row. Order: the reconcile takes it shared LAST, after global `1` → lodge → member; the clear-up takes it exclusive only AFTER the membership subscription billing season key and takes nothing after it. The settings save does not take it before its upsert (#5190 review), so it never holds the key while that upsert waits on the settings row behind a config import's transaction. So no holder of this key ever waits on a billing confirm or on the settings row, and a `lock(1)` holder waits on it only for a clear-up's own short, provider-free writes, or briefly behind an assignment save's audit insert. Shared holders never exclude one another. The config import's own settings write takes neither key; its post-commit clear-up takes both, and waits for any reconcile that read the old rule. `subscription-liability-opt-in.realdb.test.ts` forces a real roll-forward while the season key is held (it finishes, and no `lock(1)` holder is seen waiting) and a reconcile behind a rule writer (it waits, then reads the committed rule). |
| **Authoritative fee schedule** | `hashtext("fee-schedule:<domain>:<key>")` | `lockFeeSchedule` (`authoritative-fees.ts`) | — | Serialises effective-dated membership or entrance-fee schedule changes for one configured key. The fee-configuration route takes only fee-schedule keys; billing a family to a member takes that family's own row instead (`lockFamilyGroup`, ALP-1253). Config-transfer apply (#5248) takes the `subscriptionCategory` key of every existing category the bundle's fee or component rows name, sorted by id, after the config-import singleton and any policy-set and lodge keys and before its in-lock re-plan; a category the import creates needs none, as no other writer can see its id yet. No writer holds this key and then waits for a config-import, policy-set or lodge key, so the edge is one-way. |
| **Member partner link** | sorted `hashtext("member-partner-link:<memberId>")` keys | `acquireMemberPartnerLinkLocks` (`member-partner-lock.ts`), called by `lockPartnerMembers` (`member-partner-link.ts`), `claimPartnerInviteToken` (`partner-invite-token.ts`, ALP-1253) before its first row, existing-member parent-link writers, nomination mapping, the reviewed move (`bed-allocation-move.ts`) and member merge (`member-merge.ts`) | — | Serialises partner-link invariants across every member touched by a link, including the direct parent/partner exclusion in `INV-LIFE-024`; same-family keys are sorted. The CONFIRMED partial uniques are per side (`memberAId`, `memberBId`), so "at most one confirmed partner" is enforced by this key alone — every writer of a partner link, every existing-member writer that adds a direct parent, and every reader whose relationship read decides such a write must hold the complete affected set. Partner-only service paths take ONLY this advisory family; a partner claim then waits for rows (group, membership, token and `Member`) while it holds it, which is safe because a member merge takes no row before these keys. Parent writers take any member-lifecycle keys first, then this family; the reviewed move and merge likewise take it after member-lifecycle, so the edge remains one-way (#2595, #3271). Create-new-member paths are structurally outside this cross-table race because the generated child id cannot already own a partner row; the closed-world writer census records those sites rather than silently exempting them. |
| **Xero member contact link (legacy key)** | `hashtext(<memberId>)` | short local-link transactions (`xero-contacts.ts`) | — | First-writer-wins local `Member.xeroContactId` linking after provider work. This legacy unnamespaced key is shared by both Xero contact-link writers; do not copy it for new domains. |
| **Diagnostics budget reserve (per month)** | `hashtext("diagnostics-budget-reserve"), hashtext(<month>)` | `reserveDiagnosticsBudget` **and** `settleDiagnosticsRoundtrip` (`ai-diagnostics-usage.ts`, AID-2 #2371) | — | Serialises every AI Diagnostics budget RESERVE **and** SETTLE for one billing month so the reserve's read-check-insert (sum live reservations + settled spend, compare to budget, insert reservation) is atomic against concurrent reservers AND against a settle's reservation-delete + `settledCents` increment. A burst of paid diagnostics roundtrips therefore cannot push `settled + reserved` over the monthly budget, and a settle can never commit mid-reserve to under-count committed spend; a lost claim (over budget) inserts nothing and denies the paid call. Different months do not contend. Held only for the milliseconds of each short transaction; the provider call runs entirely OUTSIDE both. Both take ONLY this key (no second lock), so no ordering cycle is possible. See "Composition: diagnostics budget reserve" below. |
| **Xero inbound cycle run claim** | session `hashtext("cron-run-claim"), hashtext(jobName)` | `withCronRunClaim` through `runXeroCronTaskList` (#4432) and `runXeroWebhookInboundKick` (#4922) | — | Scheduled inbound, HTTP cron, whole-club sync-now and the Xero webhook's after-response kick share one dedicated autocommit connection's fail-fast claim. A kick that finds it held applies row-claimed stored events only. It wraps the cycle without an open transaction; domain writers retain their own transaction locks. Connection death recovers it, with no expiring live-holder lease. See the Xero inbound cycle run claim section below. |
| **Backup run claim** | `hashtext("backup:run-lock")` | `claimBackupRun` (`backup-run.ts`, #2095) | — | Single-flights managed database backups across containers (nightly cron vs admin run-now). Held only for the milliseconds of the reap-stale → active-check → insert-RUNNING claim transaction; the `pg_dump`/upload pipeline runs entirely outside any transaction, so a crashed run can never wedge the lock (a dead RUNNING row is reaped by heartbeat age on the next claim). Single-lock holder; composes with no other family. The config-transfer pre-apply safety backup deliberately bypasses this claim (it must run inline; concurrent dumps are independent snapshots writing uniquely-named files). |
| **Calendar series** | `hashtext("calendar-series:<seriesId>")`; for a work party's entries `hashtext("calendar-series:work-party:<workPartyEventId>")` (#5148) | `lockCalendarSeries` (`calendar-service.ts`); `lockWorkPartyCalendar` (`calendar-work-party-entries.ts`) for the work-party key | — | A whole-series regenerate, propagate, collapse or delete, so two editors cannot interleave a delete-and-regenerate and duplicate or drop occurrences. The work-party key serialises every writer of one work party's linked entries: create's and **Add to calendar**'s own transaction, the work-party edit (`updateWorkPartyWithCalendar`) and the work-party delete. Each takes the key FIRST and re-reads the work party after it; under the key the edit writes the `WorkPartyEvent` row, then the `PromoCode` row, then the calendar rows, and the delete removes the calendar rows, then the `WorkPartyEvent` and `PromoCode` rows. Because every holder queues on the key before any row, the row orders never meet. Single-key holders: neither key composes with any booking, money, capacity or lifecycle key, and the two keyspaces are disjoint. `work-party-calendar.realdb.test.ts` forces each interleaving. During a blue/green window the old colour's work-party delete takes no key, so it can deadlock (40P01) with a new-colour Add or edit of the same work party; one transaction rolls back whole. |
| **Xero supplementary invoice per anchor** | `hashtext("xero-supplementary-invoice"), hashtext(<BookingModification id, or ManualRefundTask id for a second ask, or Booking id for the change-capture receipt's planning gate and plan store and the enqueue's booking-first key, #3953>)` | `enqueueXeroSupplementaryInvoiceOperation` (`xero-supplementary-invoice-enqueue.ts`, #3170; moved out of the outbox by #4930); since ALP-1125 an officer's retry claim, the late-capture requeue and the send gate; since ALP-1179 an officer's mark; since ALP-1225 the review charge's own restate; since ALP-1257 the raise of a gap's treasurer task | anchor | Single-flights "does this booking change already have a supplementary invoice going out?" so one edit can never send two. Held only for the milliseconds of the link-check -> queued-check -> raise-or-create transaction; the Xero round trip happens later, in the outbox worker, entirely outside it. Who holds this key, in what order, and what proves it: [Xero supplementary invoice per anchor](#xero-supplementary-invoice-per-anchor-who-holds-the-key-3170) and the sections after it. |

The `MemberParentPartnerExclusion` rows are the database serialization layer for
the member-partner-link family (#3271). They are not a new advisory-lock family.
After any required member-lifecycle locks, application writers acquire every
sorted `member-partner-link:<memberId>` key, then UPSERT each canonical unordered
pair row in C order with `ON CONFLICT ... DO UPDATE` so an existing row is really
locked. Only then do they re-read parent and partner facts and write. Merge derives
the complete prospective pair set before taking this layer. The source-table
statement triggers take no advisory lock; they net all old/new edge deltas, update
pair rows in the same C order, and make a direct-SQL bypass serialize on the pair
primary key. Thus the only composed direction is member lifecycle → partner
advisory → pair row → relationship rows. The real-PostgreSQL #1881 suite covers
application/application, application/direct-SQL, direct-SQL/direct-SQL, reversed
pair lists, multi-row updates, endpoint changes, cascades, and unlink recovery.

### Xero supplementary invoice per anchor: who holds the key (#3170)

No holder of this key takes a new lock after it, so wherever it composes it is the LAST lock of its transaction; ten holders take more than one of these keys (the supplementary ENQUEUE, booking then change, #3953 round 7 below; the SUPERSEDED-INVOICE MOVE, #3403 below; since #4324 a #3980 GAP invoice's enqueue, every anchor it bills, sorted, below; and since ALP-1125 the RETRY CLAIM, its LATE-CAPTURE REQUEUE and the SEND GATE, and since ALP-1179 the OFFICER'S MARK, in that same order through that same helper, below; since ALP-1225 the SECOND ASK, its change's key and its own, sorted, below; and since ALP-1257 the GAP'S TASK RAISE and the REFUSED RECEIPT'S SECOND LOOK, each every anchor the gap bills, sorted, below). SIX callers compose it after other locks, the fifth being the OFFICER'S MARK where it names the invoice (ALP-1198, `lock(1)` -> this key, below) and the sixth the ORGANISER'S EXTRA INVOICE, queued with its change (#4299, `lock(1)` -> this key, [above](#organiser-bank-transfer-extra-invoices-4299)). #3947's (owner decision 22 Oct 2026, option 2): an officer's review charge on the `invoice` route queues its edit's supplementary invoice INSIDE the completion's transaction through `enqueueEditReviewChargeInvoiceInTransaction`, after that transaction's `lock(1)` and member-credit keys and as its last lock, so the order there is global -> (member-credit) -> this key and no cycle is possible; only the outbox row is written, the kick runs after the commit, and the invoice commits with the share, so the next share of the edit, behind it on `lock(1)`, always sees it (`supplementaryInvoiceStillComingWhere`). A unique violation there aborts the completion, which leaves the task OPEN. And since #4324 (`INV-PAY-144`) three after a #3639 approval task's row, set out below: the KEEP'S DECISION (task row -> anchor), the APPROVAL's settlement (task row -> anchor) and the PAID-ANOTHER-WAY CLOSE (lock(1) -> Payment -> task row -> anchor). Its other TWENTY-ONE callers - the three of ALP-1125, the one of ALP-1179 where it names no invoice, the restate of ALP-1225 and the GAP'S TASK RAISE and the REFUSED RECEIPT'S SECOND LOOK of ALP-1257 below, the six enqueue callers below, the LATE-CAPTURE RE-QUEUE, the CHANGE-CAPTURE RECEIPT, its PLANNING GATE, its PLAN STORE, its UNSENT-INVOICE SWITCH, the OFFICER RETRY's re-check after them, the SUPERSEDED-INVOICE MOVE and its RETURN (#3403) - arrive holding nothing, save the CHANGE-CAPTURE RECEIPT's enqueue where the keep's decision calls it on its own transaction (`store`), holding the task row and the anchor it re-takes, and (#4381) where a paid-another-way close calls it so, holding lock(1), the Payment row, the task row and that anchor: the edit-settlement callers reach it post-commit through a fire-and-forget `queueXeroBookingEditSettlement`; the booking-vs-Xero repair pass (`xero-booking-repair-passes.ts`, `QUEUE_SUPPLEMENTARY_INVOICE`) calls it DIRECTLY from an operator-driven admin/CLI action that opens no transaction and takes no advisory lock; and since #3181 the payment-recovery worker calls it through `completeDeferredXeroSupplementaryInvoice` when it raises the supplementary invoice a failed additional-payment mint deferred - that worker claims its recovery row with a status-guarded `updateMany` rather than a transaction and holds no advisory lock, and its Stripe round trip has completed before this line; and since #3193 the SECOND ASK (`raiseSecondEditReviewChargeInvoice` -> `enqueueXeroSecondSupplementaryInvoiceOperation`) takes it on a review task's id, from the settlement's own fire-and-forget continuation after that settlement has committed, so it too holds nothing and takes two, that id and its change's, sorted (ALP-1225); since #3954 the RE-ISSUED ASK's invoice (`queueReissuedAskInvoice`, `reissued-ask-invoice.ts`) is queued by the minter after its Stripe round trip and by the payment-recovery replay, neither inside a transaction nor holding an advisory lock; and since #3955 the PRIMARY-INVOICE CHANGE-FEE GAP (`queuePrimaryInvoiceChangeFeeGap`, `xero-primary-invoice-fee-gap.ts`) is queued by the outbox worker's booking-invoice handler after its Xero call returns, on the module client with no transaction or advisory lock open. Since #3641 (`INV-PAY-104`) the key has ONE spelling, `lockSupplementaryInvoiceAnchor` (anchor = the operation's `localId`), called by the enqueue and by the LATE-CAPTURE RE-QUEUE (`releaseXeroSupplementaryInvoiceForCapturedPaymentIntent`, `xero-supplementary-invoice-late-capture.ts`), which takes it on a reaper-retired operation's anchor for covered-check -> link-check -> queued-check -> revive, so a revived invoice and a fresh enqueue can never both go out (since #3953 round 8 the revive also asks `anchorCaptureHasReceipt` under that lock and revives the invoice unpaid where the capture's own receipt is linked, RUNNING or holding a stored decision - which it stores under this same key - so the capture keeps one recorder; proven against real PostgreSQL in `additional-capture-receipt.realdb.test.ts`, the revive queueing behind a plan store holding the anchor); its callers, the Stripe webhook's additional-payment handler, the confirm-modification-payment route and the waiting-invoice reaper (`xero-waiting-invoice-reaper.ts`, for an invoice whose payment already arrived), reach it after the capture is recorded, holding no transaction and no advisory lock, and no provider round trip runs inside it (the reaper's Stripe reads run in its plain loop, before and outside).

### Supplementary invoice anchor: an officer's retry, the late-capture requeue and the send gate (ALP-1125)

Three callers of `lockSupplementaryInvoiceAnchors` (`INV-PAY-183`; tier, order
and site per `INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). It is the enqueue's
own helper, so all but the send gate take the booking's key first where a payment
could be recorded for a capture no change can be read from, and all four then
take the key of every change billed, sorted. Each of the three opens its own short READ COMMITTED transaction holding
nothing, takes no `lock(1)`, reads on that transaction, and makes no Xero call
inside. No new key and no new raw site.

- **The retry claim** (`claimSupplementaryInvoiceRetry`,
  `xero-supplementary-invoice-retry-claim.ts`): keys, then the clicked and the
  queued row, sorted by id, by an `updateMany` guarded on FAILED, unresolved and
  replayable, then the plan again, then the retry's own RUNNING row. A lost guard,
  a changed plan or a unique violation on the correlation key is a 409, and
  nothing is sent. Its Xero lookups and its send follow the commit.
- **The late-capture requeue** (`requeueSupplementaryInvoiceUnderItsKeys`, same
  file): the same keys, guards and second plan, then the queued row back to
  PENDING on the same transaction.
- **The send gate** (`passSupplementaryInvoiceSendGate`,
  `xero-supplementary-invoice-send-gate.ts`): asked by the invoice sender just
  before every `createInvoices`, from the outbox worker or a retry, never with
  the booking's key. It re-reads its own claim, the change's links and its other
  attempts, and writes the send on its row (`createSending`) or stops. An
  officer's mark stops it too, by the rules a Retry's plan uses: marks are written
  under these keys, so one that lands between a refused send and the cooldown
  give-back, or beside a queued row, is found here (ALP-1179). The give-back itself
  is guarded on `MAY_RUN_AGAIN`. A send
  Xero never answered under another key stops it at any age, whatever status its
  row has since (queued again, claimed, or closed for a resolved sibling), and
  so does the row's own earlier send under another key than the one about to go.
  One under its own key stops it once five minutes have passed since Xero FIRST
  heard that key, a minute before Xero forgets it (ALP-1154): the first use is
  the earliest any row for the change records (`keyFirstUsedAt`), a try Xero
  refused included, and it is never restarted. A key Xero only ever refused may
  go again at any age. That age is asked again before every try inside
  `callXeroApi`, from the key's first use and else from this call's first try
  that reached Xero, with no key and no transaction (`onlyWhileXeroKnowsKey`).
  A key only refused is asked too, where Xero still knew it as the call began:
  past the five minutes the call ends on its last refusal, since a run begun
  meanwhile may have raised the invoice under it.
  Each try is ended on the wire after 30 seconds without an answer
  (`withXeroRequestTimeLimit`, `XERO_CREATE_TIME_LIMIT_MS`), which counts as
  unanswered. That ends our side inside the minute left; bytes already on their
  way could, rarely, still reach Xero after it forgets the key. Before every try
  the run also reads, with no key, that it still owns its row: one that outlived a
  Mark failed while it waited for our rate limit sends nothing (ALP-1179). A connection that
  never opened used no key and sent nothing. The
  organiser-extra waiver check (#4299 S1) is asked inside it. After every failed
  send, a second such transaction under the same keys (`storeStampAfterFailure`)
  writes `createSending` alone: what it said before, where Xero or our cooldown
  refused the send or no connection opened, with the key's first use beside it,
  or else that Xero never answered (ALP-1154). It lands on this
  claim's RUNNING or FAILED row only. A gate transaction that fails before its
  commit (most often waiting for a key) is a plain stop, nothing sent; a failed
  commit is not called unsent.

Rows are written after the keys, so a run waiting for a key holds no row, and a
run holding rows waits for no key. Proven against real PostgreSQL by
`xero-supplementary-invoice-races.realdb.test.ts`, including the claim and the
enqueue queued behind one holder in both orders, and the change's key being free
while Xero is called.

### Supplementary invoice anchor: the officer's mark (ALP-1179)

A retry sends on a row of its own, so a guard on the clicked row alone let a mark
and a retry both stand: the officer billed $90.00 by hand and the app billed its
own. For a supplementary invoice create, both mark routes (mark non-replayable
and resolve) now go through `markSupplementaryInvoiceAttempt`
(`xero-supplementary-invoice-mark.ts`, `INV-PAY-183`), a fourth caller of
`lockSupplementaryInvoiceAnchors` (tier, order and site per `INV-LOCK-001`,
`INV-LOCK-002`, `INV-LOCK-003`). One short READ COMMITTED transaction, opened
holding nothing, with no Xero call inside, and no `lock(1)` save where the
officer names the invoice (ALP-1198, after the steps):

1. before the transaction, straight after the route reads the clicked row, read
   the attempts and any queued Retry of them (`readAttemptsBeside`), so a whole
   Retry that ends before the mark begins is seen too;
2. take the key of every change the row bills, sorted. Never the booking's: a mark
   records no payment;
3. write the clicked row, status-guarded, with its audit row where the route
   writes one there;
4. LAST, read the same rows again and roll everything back with a 409 where one is
   PENDING or RUNNING, is new, or has run since step 1.

Keys before rows is the retry claim's own order, so no cycle. A retry that had the
keys first has committed its RUNNING row by step 4. One that comes after plans
again under the keys and meets the mark, on any attempt billing one of its
changes: a combined invoice and one of its changes' own bill the same money. The
REQUEUE row and the PARTIAL repair take no key: a queued or claimed REQUEUE row
is seen in step 4, and a repair claims the clicked row itself, so its guarded
write and the mark's exclude each other. Mark non-replayable looks at the rows
sharing the row's correlation key, or at every attempt of the same changes where
the row holds none.
Resolve says the money was billed by hand, so it looks at every attempt of the
same changes, and a WAITING_PAYMENT one refuses it too. A key not free in time
answers 503. No new key and no new raw site.

**A mark that names an invoice takes `lock(1)` first** (ALP-1198, `INV-INT-058`,
site `markSupplementaryInvoiceAttempt#1`). Resolve on an extra invoice Xero never
answered for records the invoice the officer found, and one invoice is recorded
once, whatever it bills. The other answers that name one, a booking's
(`nameInvoiceOnRow`) and a failed refund's reversal
(`claimResolveSayingReversal`), hold `lock(1)`, so this mark takes it before step
2, and the later of two sees the earlier's record and is refused with a 409. The
changes' keys stay the last advisory lock, and no holder of one, or of the clicked
row, then waits for `lock(1)`, so no cycle. A mark that names no invoice takes no
`lock(1)`. A joining fee's or a subscription's own run records the invoice it
finds by reference and takes no `lock(1)`, so a number whose invoice carries one of
their references is refused before any lock. Proven against real PostgreSQL in both
orders by `xero-unanswered-answers.realdb.test.ts`.

The settling share's repeat of an unanswered invoice (`repeatUnansweredInvoiceForShare`)
adds no holder: it runs after the settlement commits, holding nothing, and sends
through the retry claim and the send gate above, and its share is then queued by
the ordinary enqueue. Proven against real PostgreSQL by
`xero-supplementary-invoice-races.realdb.test.ts`, the mark and the retry each
waiting on the other's keys in both orders.

### Supplementary invoice anchor: a share settled beside money an officer marked (ALP-1225)

An officer's mark, either kind, says that part of a change is theirs to bill. The
enqueue used to see no live row and no link, and queued the change's full settled
total: $120.00 beside the $90.00 raised by hand. `readOfficerMarkedMoney`
(`xero-supplementary-invoice-officer-marks.ts`, `INV-PAY-183`) now reads the marks
under the change's key, the key they are written under, so a mark that lands
during an enqueue is seen or waits. Tier, order and site per `INV-LOCK-001`,
`INV-LOCK-002` and `INV-LOCK-003`: no new key, no new raw site, still the last
lock of its transaction, and no Xero call under it. Who asks it:

- **the enqueue**, after the attempts and before the links: marked and not covered
  answers `officer-marked` and queues nothing;
- **the second ask**, which bills one share on its own invoice: it now takes the
  change's key and its review task's key, sorted in the one helper call, and goes
  only where what was billed and marked before it comes to exactly the settled
  total less the share;
- **the restate.** From inside the enqueue it runs on that transaction. From the
  review charge's own caller after its commit, which held nothing and took no key
  before, it now opens one short transaction under the change's key;
- **the late-capture requeue**, under the keys it already holds;
- **an officer's Retry of a change's own invoice** (ALP-1258), in its plan, in the
  plan made again under the keys its claim holds, and last in the send gate under
  the same keys: a mark on any other attempt, whatever its amount, refuses it. A
  non-replayable mark on another amount that commits after the claim and before the
  gate stands, and the gate stops that Retry. One that commits after the gate
  stands, and that Retry goes. A resolve is refused from the claim on. The gate asks
  only a row that says which request it replays (`replayedRequestId`), so a queued
  invoice still goes beside such a mark, a late capture's requeued one included;
- **the mark, and the Retry claim,** of a second ask's own row each take that
  share's change key as well as the task's, sorted (`keysOfAttempt`), so they
  exclude the readers above, and the Retry is refused after a resolve of the
  change written since that share was queued. A mark of a change's row holds that
  key already, and a resolve of one is refused while a share's own invoice for
  that change is queued or running.

All of them sort through `lockSupplementaryInvoiceAnchors`, so two holders of a
change's key and a task's key cannot cross. A request queued BEFORE the mark is not
undone by it: a resolve is refused beside it, and a mark non-replayable on another
attempt stands while it goes. Proven against real PostgreSQL by
`xero-supplementary-invoice-races.realdb.test.ts`, the mark and the enqueue each
waiting on the other's key in both orders, and the mark landing between a Retry's
claim and its gate.

### Supplementary invoice anchor: a gap checked again beside its own earlier invoice (ALP-1257)

The primary invoice's gap check runs again whenever its create is driven again.
It used to call the gap already queued wherever any extra invoice had ever been
raised on the racing edits. `readQueuedGapInvoiceCovering`
(`xero-primary-invoice-gap-anchors.ts`, `INV-PAY-136`) now answers that only for
the gap's own invoice, for at least the gap, that was not withdrawn, did not end
with no invoice (`SKIPPED`, or `SUCCEEDED` naming none) and that no officer
marked, unless the mark gave the number of an invoice Xero never answered for
(ALP-1198) and that invoice still stands there: it bills the gap. It reads before the enqueue and holds nothing, so it only ever
saves an enqueue; whether a row is written is decided under the racing edits' keys:

- **a refused row nobody marked** (`FAILED`) stops a gap invoice beside it, since
  an officer's Retry may still send it: `short-in-flight`, nothing queued;
- **a mark** answers `officer-marked`, as for any other request;
- **another invoice's live row** neither covers a gap nor is raised to it.

The gap check reads the same question again after any of those answers, and where
the gap's own invoice still does not stand it raises the treasurer's one
`UNDERBILLED` task.

**The task is claimed in the transaction that queues the invoice** (owner
decision, 29 Dec 2026: while the task is open the app sends the invoice and
closes it; once a person has resolved it, the app sends nothing).
`queueForShortfallTask` (`xero-supplementary-invoice-enqueue.ts`) does all of
this in one transaction, under the racing edits' keys:

1. a task a PERSON resolved, or a cancelled booking that has a task, stops it
   before anything is written;
2. the enqueue decides as above, and writes or finds the gap's row;
3. `closeShortfallTasksForInvoice` closes every row of the task with a guarded
   `updateMany` (`FAILED`, and resolved by nobody or by the app), naming the queue
   row. Fewer rows closed than read is a LOST claim: the transaction rolls back,
   so its queue row goes with it, and the answer is `shortfall-task`.

An officer's Resolve takes no key. Its own write is guarded on the row not being
resolved, so the row lock orders the two and PostgreSQL asks the loser's guard
again: Resolve first leaves no invoice; the close first leaves one invoice, and
Resolve is refused 409, naming the operation. Two checks at once meet on the
keys, and the second finds the first's row.

**The task is raised under the same keys** (`raiseUnderAnchorKeys`,
`xero-primary-invoice-fee-gap.ts`), after `readQueuedGapInvoiceCovering` is asked
once more there, so no task is raised beside a gap invoice another run has just
queued. A task the app closed is opened again there where its invoice was marked
without giving its number; a person's Resolve is never reopened. A gap that no racing edit anchors has
no key to take, and no invoice could be queued for it.

**The card receipts go back in the same transaction.** While the app may still
bill the shortfall (`appMayStillBillShortfall`), a receipt for one of its changes
is refused whole where a part of it would be left over: a part recorded would end the row,
and nothing brings an ended one back for its rest. That read takes no key and
decides no write to Xero: a task the app closes meanwhile still counts, and the
look below finds the invoice. A receipt refused because
the shortfall was with the treasurer (`gap-review-task`), or because its invoice
was not in Xero (`gap-invoice-not-in-xero`), is returned to `PENDING` once the
task is closed (`returnReceiptsWaitingForGapInvoice`,
`additional-capture-receipt-requeue.ts`), so it waits for the invoice. Only a
`FAILED` row with no stored decision and no officer's mark, by the guarded write
every such return uses (`returnOutboxRowToPending`). In the other order, the
receipt's worker writes its refusal while the invoice is being queued. So once the
refusal stands, the worker takes the same keys, holding nothing else, and looks
again for the gap's invoice (`refusedReceiptWaitsForNewGapInvoice`): whichever
commits second sees the other. The invoice it was refused beside does not count,
so it cannot go round for ever.

**What asks again.** `queueShortfallInvoicesNowPossible`
(`xero-primary-invoice-shortfall-sweep.ts`) puts unbilled tasks' bookings
through the same check at the start of every scheduled outbox run: at most 25 a
run, those left longest first, each put at the back of the line (`updatedAt`)
before it is asked about. It holds no key and makes no Xero call: a stale read
only asks a question whose answer is decided under the keys.

Classified: the anchor tier only, no `lock(1)` (`INV-LOCK-001`); the keys sorted
through `lockSupplementaryInvoiceAnchors`, nothing taken after them
(`INV-LOCK-002`); the raise and the refused receipt's second look are new holders
of the existing key, listed above (`INV-LOCK-003`). No new key. **Limit:** the booking's status is read without
`lock(1)`, so a cancellation that commits after that read finds an invoice
queued a moment before it, and settles it as it settles any other queued
supplementary invoice.

A mark made after the check is the officer's own act, as for any failed invoice.
Proven against real PostgreSQL by `primary-invoice-edit-race.realdb.test.ts`:
each mark, on the gap's row and on its Retry's, a refused row that is then
retried, a withdrawn one, one that ended with no invoice, an open task whose
obstacle clears, Resolve racing the check in both orders, and two checks at once.
`additional-capture-receipt-legs.realdb.test.ts` proves the receipts' return in
both orders, and `xero-primary-invoice-shortfall-sweep.realdb.test.ts` the turns.

### Supplementary invoice anchor: the change-capture receipt and its planning gate (#3953)

Since #3953 (`INV-PAY-139`) the CHANGE-CAPTURE RECEIPT (`enqueueAdditionalCaptureReceiptOperation`, `additional-capture-receipt-enqueue.ts`) takes it on the change the capture pays for (`PaymentTransaction.bookingModificationId`, else the booking - anchors it already serialises, so no new key) for find-by-correlation-key -> who-records-this-capture (`readCaptureRecorder`, on the transaction's client) -> create of the capture's one `ADDITIONAL_CAPTURE_RECEIPT` row, so it serialises with the change's own supplementary-invoice enqueue on the same anchor; it is reached from that same release's `none-queued` branch, after the capture is recorded, from the primary invoice create's link save before its gap check (`queueReceiptsForUnrecordedCaptures`, after the link's own transaction has committed), and from the repair pass's `QUEUE_ADDITIONAL_CAPTURE_RECEIPT`, all holding nothing (and, since #4324, inside the keep's decision, below). The worker plans one receipt per booking at a time through a PLANNING GATE (review round 4, `passPlanningGate` in `additional-capture-receipt-gate.ts`): on a transaction of its own it takes this lock on the BOOKING's id - an anchor the lock already serialises, so no new key - and there looks for a LIVE receipt row on the booking already stamped `ADDITIONAL_CAPTURE_RECEIPT_PLANNING`; it waits (back to `PENDING`) for one, or stamps its own RUNNING row with that code, status-guarded, and commits. Whichever takes the lock second sees the first's stamp, so exactly one passes whatever order the outbox's claims committed in, and there is no both-wait to break (round 3's `(startedAt, id)` order read the app's clock, which is not commit order). It arrives holding nothing, holds the lock for the check and the stamp only, and runs every Xero read and write after committing; the stamp ends with the row (a wait, failure or refusal writes its own code, success clears it) and a dead row stops counting past the staleness threshold (`liveRunningXeroOperationFilter`). It also waits while a LIVE invoice create for the booking runs. Round 6: the receipt STORES its decision in a further short transaction under this lock on the change its capture pays for (else the booking), after reading who records the capture again there. Since #4434 that read compares the ordered list of invoice ids, one not in Xero yet keyed by its outbox operation (a mismatch waits) and the write is an `updateMany` guarded on RUNNING and `ADDITIONAL_CAPTURE_RECEIPT_PLANNING`. No new key. And the supplementary ENQUEUE, under the same anchor, raises its invoice unpaid where a capture of the change (or the one it names) has a receipt that is linked, RUNNING or carrying a stored decision (`anchorCaptureHasReceipt`), so the two serialise on one key and one capture never gets two recorders whatever a repair sweep read. A retry whose own payment is in Xero and finds another invoice that would record the capture switches that invoice, if it has not sent, to unpaid in its own transaction under that invoice's anchor (`switchUnsentRecorderUnpaid`). Each of these transactions holds its one anchor key and nothing else - the gate's and the plan store's booking key is never held with a change's key - and no Xero call runs under any of them. Round 7 (the change a capture pays for, where its ledger row carries no stamp): REACHABLE, so settled here. Two such captures can meet an enqueue asking to record a payment - an officer's review charge (reason `edit_financial_review_charge_<change>`, no stamp), whose change the repair pass queues paid and naming the capture through `planEditReviewChargeInvoicePayment`'s `covers-ask` plan (`xero-booking-repair-classify.ts`, `queue:supplementary-invoice:<change>`); and an older member ask from before the #3954 stamp, whose change nothing records, for which the same arm with no review queues the invoice at the enqueue's default (`recordPayment` true, naming nothing). A review charge's change is read from its reason (`captureChangeId`, `additional-capture-receipt-link.ts`), so its receipt enqueue and plan store take that change's key and `anchorCaptureHasReceipt` finds it by the reason. A capture no change can be read from (`bookingHasUnattributedCaptures` - a fixed set, since every mint stamps its row, so read before any lock) stores its plan under the BOOKING's key and refuses (`change-unknown`, an officer told) where a paid supplementary invoice on the booking names no capture (`bookingHasPaidUnnamedSupplementary`); a paying, non-gap supplementary ENQUEUE on such a booking takes the BOOKING's key first and then its anchor's, and `anchorCaptureHasReceipt` counts every such capture on the booking. Round 9: only an invoice NAMING NO capture can record such a capture, so only that enqueue takes the booking's key first and only it counts them - an invoice naming its capture records that one alone. The unsent-invoice switch sets unpaid only the change's own invoice or one naming the capture, never a #3980 gap invoice (which may pay for other captures), and an officer's inline Retry of a change's invoice (`xero-operation-retry.ts`) asks again, in its own short transaction under this key on the change and holding nothing else, whether the row the invoice was QUEUED on - this one, or the one a retry's own row leads back to (ALP-1119, `INV-PAY-183`) - is now unpaid or a capture's receipt records it (`supplementaryReplayMayRecordPayment`), before its Xero call, outside the lock; round 11: where a receipt records it, that transaction sets the row itself unpaid, guarded on the unsent statuses (round 12: FAILED or PARTIAL, and only a receipt that linked its payment or stored its decision counts - a bare RUNNING one reads the row again under this key before it decides), and the late card charge's change-invoice requeue asks the same before it requeues, keeping the stored payload rather than writing back the one it read. That enqueue is one of the transactions holding more than one of these keys (every one is listed under the anchor section above): it, booking -> change; #3403's move, below, booking -> change or two changes sorted; and the #3980 gap enqueue, next, its anchors sorted. No holder of a change's key takes a booking's, so no cycle.

### Supplementary invoice anchor: a gap invoice and a kept change capture (#4324)

Since #4324 (4384-R2, `INV-PAY-144`) a #3980 GAP invoice's enqueue takes the key of EVERY racing edit its combined amount bills (`primaryInvoiceGap.billedChangeIds`, its anchors), sorted - the one order - and never the booking's, then asks of each whether a kept capture's own invoice bills it (`keptInvoiceBillsChangeCapture`), refusing (the treasurer's UNDERBILLED task, naming that change) where one does; every other holder of a change's key, but for the three of ALP-1125, the one of ALP-1179 and the second ask of ALP-1225 above that sort theirs the same way, holds that one alone (the keep, the approval and the paid-another-way close, each after its task row, as its last lock) or takes the booking's key first and then change keys in that same sorted order (the supplementary enqueue, #3403's move), so the sorted set cannot cycle with them, and a keep on a non-first anchor serialises with the gap that bills it. Proven against real PostgreSQL by `kept-change-capture-record.realdb.test.ts` (the keep holding the second anchor, the gap check queued behind it). Since #4324 (`INV-PAY-144`) the KEEP'S DECISION for a kept change capture on a cancelled, invoiced booking (`planKeptLateCaptureXeroRecord`, `late-capture-kept-xero.ts`) takes this key on the change (else the booking) AFTER the #3639 approval task's row (see "Kept late-capture task row") and as its last lock - inside the dismissal's claim, and in the repair tool's `QUEUE_KEPT_LATE_CAPTURE_RECORD` transaction - and there finds the capture's receipt or kept-capture invoice, reads the change's evidence and queues one recorder (the receipt's enqueue on the same transaction, re-taking the key it holds); since #4382 and #5220 (`INV-PAY-144`; tier, order and site per `INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`), on the change-invoice route it re-queues a reaper-retired change invoice under the key it holds (`reviveRetiredSupplementaryInvoice`, the late-success release's own guarded `CANCELLED` + `STALE_WAITING_PAYMENT` update), queues that capture's receipt on the same transaction where the invoice goes out unpaid (the receipt's enqueue re-taking the key, `requireUnpaidChangeInvoice`), or stamps a refusal `STALE_WAITING_PAYMENT_CAPTURED` with the release's same guarded claim, so the keep and a racing release serialise here and one wins each write, and only the winner of a refusal emails the officer, after its commit (proven in both orders in `kept-change-capture-record.realdb.test.ts`); no new key, site or order; the APPROVAL's settlement (`settleKeptLateCaptureRecordOnApproval`) takes it the same way, after its claim and before its first outbox write (`lockKeptCaptureAnchor`), to withdraw a receipt that has stored no decision; a PAID-ANOTHER-WAY CLOSE takes it after `lock(1)`, the Payment row and the task row (read again there, #4381), inside its plan (`paidAnotherWayXeroPlan`, review CONC-1), so what records a change capture is read under it - since #4381 the keep's own reading (`readKeptCaptureRecord`), split as the keep splits it - and its record queued under it (`queuePaidAnotherWayXero`): the kept-capture invoice, or the capture's own receipt through the receipt's enqueue on the close's transaction, re-taking the key, an undecided FAILED receipt put back to run by a write guarded on FAILED and the request read (`returnOutboxRowToPending`): lock(1) -> Payment -> task row -> anchor; the repair tool's run of that split (`queueMissingPaidAnotherWayReceipt`) takes task row -> anchor on a transaction of its own, reading the task under its row and taking the anchor only where it is still COMPLETED, as the keep's decision does for DISMISSED; and the receipt's worker, where its unlocked read finds the capture no longer owes its receipt (`lateCaptureReceiptOwed`: kept, or since #4381 approved and closed paid another way), decides again in its own short transaction under it before any Xero call, and in every case its PLAN STORE reads the approval task again under it and, where the receipt is no longer owed, closes its row CANCELLED in that same transaction (a status-guarded `updateMany` on its RUNNING claim), so a re-keep queued behind the key finds no live receipt and queues a fresh one. The supplementary ENQUEUE raises no invoice under it for a change a live kept-capture invoice bills (`keptInvoiceBillsChangeCapture`). Task row -> anchor, never the reverse, and no anchor holder takes a task row, so no cycle. Proven against real PostgreSQL by `kept-change-capture-record.realdb.test.ts`.

### Supplementary invoice anchor: the in-transaction caller, the outbox-only write and their real-PostgreSQL proofs (#3947)

#3947's in-transaction caller passes `recordPayment: false`, so it never takes the booking key and stays global -> (member-credit) -> one anchor key. Proven against real PostgreSQL by `additional-capture-receipt-unattributed.realdb.test.ts`: a review charge's planned receipt makes its change's paid invoice unpaid, and the enqueue queues behind a holder of the booking's key, then raises its invoice unpaid. The gap invoice never pays itself from a capture a receipt row claims, the gap invoice naming the captures it does take. It writes only the outbox row; the worker's Xero reads and payment run later, in the outbox, outside any lock or transaction. Proven against real PostgreSQL by `additional-capture-receipt.realdb.test.ts`: an enqueue queueing behind a holder of the anchor, the webhook and the confirm route racing through it, and - for the planning gate - two receipts driven through the outbox's real claim and the real worker from one barrier, of which only one reaches Xero while the other waits for it, with a dead create blocking neither and a live one blocking both. Its guarded `updateMany` writes (status CANCELLED and code `STALE_WAITING_PAYMENT`) are what make the racing callers revive once and alert at most once. Proven against real PostgreSQL by the "FORCES the revive-versus-enqueue interleaving" case in `edit-financial-review-races.realdb.test.ts`.

### Supplementary invoice anchor: the superseded-invoice move (#3403)

Since #3403 (`INV-PAY-140`) the SUPERSEDED-INVOICE MOVE (`followSupersededAskInvoicesToCarrier`, `superseded-ask-invoice-carry.ts`) takes it on each change whose `WAITING_PAYMENT` invoice it re-points at the request carrying that change's balance, AND on that carrier's own key - the change its capture pays for (`captureChangeId`), else the booking - so the cover check over everything naming the carrier and the decision whether its capture's receipt already records it are one act with every other move onto it and with that receipt (review C2, C3). Order: the booking's key first, else the two changes' keys sorted; one key where they are the same change. One short transaction per change, holding those keys and nothing else, for re-read ledger and booking -> link-check -> queued-check -> carrier-cover check -> an `updateMany` guarded on `WAITING_PAYMENT`, the intent it waited on, the correlation key it read, no error code and no resolve mark. Its callers - the supersede's cancel step in the recovery worker and the Stripe webhook's cancel completion (each after its FAILED write, before the recovery row completes, or after the captured hand-off's claim committed), every superseding minter after its cancels (`cancelSupersededAdditionalIntentsNow`, after the minter's Payment-row-locked writes have committed), an edit's Xero leg after its own enqueue committed (`followSupersededAskInvoicesForIntentSafely`) and the waiting-invoice reaper's loop - hold no transaction, advisory key or row lock there, and a captured carrier's late-capture release runs after the move commits. Its RETURN (`returnMovedInvoicesToCapturedIntent`, `superseded-ask-invoice-return.ts`) runs inside that release for a kept capture of the FIRST intent, before the release reads: one short transaction per change holding that change's key alone (where such a capture's receipt decides), which asks `anchorCaptureHasReceipt` for that capture there, the same guarded write back. The review charge's post-commit restate (`restatePendingSupplementaryInvoiceAmount`, under the change's key in its own transaction since ALP-1225) guards its write on the whole stored request it read (`sameStoredRequest`, ALP-1154; the waiting intent is part of it), and the move its write on the correlation key a raise rewrites, so neither writes the other's payload back (review C1). The same guard stops a raise where the row was claimed, sent without an answer and given back between that read and the write, and a row whose earlier send may be in Xero is not raised at all (`queuedRowMayHaveBeenSent`, `INV-PAY-183`). A price reduction's retire (`retireUnpaidAskChain`) holds the Payment row, not this key: the move's guard and the retire's `WAITING_PAYMENT` filter over every intent of the chain (re-evaluated on the moved row) decide, so whichever writes second matches nothing or retires the moved row, and the retire attributes a moved invoice by the intent it first waited on (`parkedFromPaymentIntentId`). Proven against real PostgreSQL by `superseded-ask-invoice-carry.realdb.test.ts`, each order FORCED on the key: against that retire and against the repair pass's enqueue, both orders; the move against the captured carrier's real receipt plan store on the carrier's key, both orders; and the carrier's capture and release landing while the move waits on the change's key. The retire's read-then-write and the move's in-transaction read-then-commit are not split by a hook: their exclusion rests on the guarded writes above, which the unit suites drive by landing a writer between read and write.

### Supplementary invoice anchor: why #3170 created the key, the P2002 abort, the short-sent residual and the second ask (#3193)

So no ordering cycle is possible. This enumeration is written to be audited, so a new caller belongs in it before it belongs in the tree. It exists because #3170 made two review settlements of ONE edit contribute to one combined total: both restate first, both find nothing queued, and the queued-operation lookup deduped on a `correlationKey` BUILT FROM THE AMOUNT - so $200 and $30 were two keys, two operations and two invoices. The lookup is now scoped to the anchor, and an operation asking for less is RAISED through `restateQueuedSupplementaryInvoiceAmount`, which refuses to lower. Note that `startXeroSyncOperation` runs on this transaction's client, so its P2002 fallback (re-read the winner's row) cannot run here - a unique violation aborts the surrounding transaction. Under this key that fallback is unreachable rather than needed: a concurrent enqueue for the same anchor is serialised behind us and finds our row through the queued-check. Residual, stated: a share settled AFTER the worker has claimed the operation (RUNNING) or after the invoice has been sent cannot join it, so the invoice bills the earlier figure and the difference is collected by hand. The enqueue reports that as `outcome: "short-sent"` (the invoice exists) or `outcome: "short-in-flight"` (the worker has merely claimed the row) and the settlement writes `booking.editFinancialReview.chargeShareUncollected` (leg `xero-invoice`) so an officer can find it - one invoice, never two, and never a silent shortfall. Proven against real PostgreSQL by the "FORCES the two-settlement interleaving" case in `edit-financial-review-races.realdb.test.ts`, which a PostgreSQL shard runs in CI. Since #3193 that stated residual is BILLED rather than collected by hand, and the way it is billed does not add a lock site: `enqueueXeroSecondSupplementaryInvoiceOperation` is a named wrapper over this same enqueue, so the link-check -> queued-check -> write stays the one place that decides whether an ask already has an invoice going out. What widens is the KEYSPACE - the anchor is now the `BookingModification`, or the `ManualRefundTask` whose settled share the invoice bills. A second ask is fenced against its own replays, takes its change's key as well since ALP-1225 (so a mark is seen or waits), and is invisible to every read that decides whether the booking change already has an invoice going out, which is what stops the change's own restate raising a $30 follow-on to the $230 combined total on top of an invoice already sent. One read is scoped by PAYLOAD rather than by anchor and so could have seen it - `attachPaymentIntentToWaitingSupplementaryInvoiceOperations`, which matches `requestPayload.bookingModificationId`; since the #3193 fix round it also filters `localModel: "BookingModification"`, so the separation is structural rather than a consequence of the wrapper's call-site flags. It bills that ONE share, never a difference, so two shares settling concurrently after the invoice went out queue two independent invoices for two different amounts rather than two copies of one difference. ONLY `short-sent` buys a second ask (#3193 fix round), and since ALP-1225 `officer-marked` where the sums below agree. A RUNNING row can be returned to PENDING un-attempted by exactly one route - a process-global Xero cooldown refusal, which `processXeroOutbox` un-claims because this claim sent nothing (an operator Requeue, and the repair pass's `REQUEUE_XERO_OPERATION` through the same helper, leave the original FAILED and replay a separate `REQUEUE` row inline; the stale-RUNNING reset writes FAILED) - and the next settlement then raises it to the COMBINED total, unless an earlier claim's send may be in Xero (ALP-1154), which already contains any share billed separately in the meantime. Since the second ask is anchored elsewhere by design, that restate cannot see it and cannot cap itself, so shares of $200/$30/$50 would bill $310 for a $280 edit. `short-in-flight` therefore raises nothing and takes the recorded-shortfall path, and the record tells the officer to compare the booking against Xero rather than to bill.

### Composition: lodge admission, deactivation and hut-leader assignments (#2701)

The immutable lodge id is the one mint for this cohort's per-lodge key. Booking
creation resolves an explicit requested lodge id, then takes any applicable
global tier followed by that lodge's capacity key. Only after the key is held
does it re-read active status, member access and the requested room before
admitting a draft, confirmed booking or waitlist entry. Lodge deactivation
takes the config-transfer singleton first, then the same target-lodge key, and
re-reads the target, the other-active-lodge predicate and all blocking
dependencies. Consequently a create cannot validate an active lodge and commit
after its deactivation, while two attempts to deactivate the last two lodges
cannot both validate the other's stale active state.

There are **six** writers of `HutLeaderAssignment`. Three of them decide the
overlap predicate, and those three take this per-lodge key and re-read overlap
under it. The guarantee that buys is narrower than "one lodge cannot end up
with two overlapping hut leaders", and the narrower statement is the true one:

> No two hut-leader assignments overlap by more than one day at one lodge,
> **except assignments created by the school-approval path**, which neither
> decide the predicate nor are counted by it.

The second half of that exemption is #2926. Until then the school path did not
decide the predicate but its rows still *blocked*, so a school group silently
refused every later manual or cron assignment for those nights while never being
refused itself. Nothing had decided that asymmetry. The owner decided it on 17
Aug 2026: teacher records do not block independent assignments. Only that one
direction changed — whether an existing assignment blocks a TEACHER is
unchanged, because the school path still runs no overlap read.

**The exemption is keyed on `HutLeaderAssignment.source`, the provenance the
CREATING writer stamps, and that is load-bearing rather than an implementation
detail.** The first attempt keyed it on `Member.role != "SCHOOL"`, which reads
correctly and is wrong: `Member.role` is DERIVED and admin-writable
(`legacyRoleFromAccessRoles` maps the `ORG` access role to `SCHOOL`, and the
member editor's User Type control grants `ORG`), so reclassifying an ordinary
member as an organisation removed their LIVE assignment from the predicate and
let an admin or the cron create a second overlapping leader for those nights.
Reading the access role instead fails the same way one step earlier —
`accessRoleTokensForUserType("organisation")` returns `["ORG"]`, dropping
`USER`. `Member.role = "SCHOOL"` is also the school CONTACT member, not only a
teacher. `source` is written once by the insert and by nothing afterwards, so no
membership edit can move it.

There is no unique constraint on the range behind the application check, so
that holds only for as long as all three keep deciding under the key:

- `POST /api/admin/hut-leaders` — role-only and bed-holding alike. Member,
  overlap and optional bed-availability checks all re-run under the key. A
  bed-holding write additionally asks, under the key, which existing whole-lodge
  holds the bed would narrow (`INV-CAP-038`, #2698) and refuses with
  `409 CUSTODIAN_OVERLAPS_WHOLE_LODGE_HOLD` unless the officer has accepted.
- `PUT /api/admin/hut-leaders/[id]` — including an edit that clears the bed or
  never had one. #2887 corrected this: #2286 had locked only the bed-holding
  branch on the reasoning that releasing capacity is safe, which is true of
  capacity and false of the overlap predicate a bedless edit can still break by
  MOVING DATES.
- `cron-hut-leader-auto-assign` — two changes, from two PRs, and both are
  needed. #2915 restructured the job to iterate active lodges and decide every
  question per (lodge, night): one lodge's leader used to silence every other
  lodge for that night, and two lodges with one eligible adult each summed to
  two so neither got one. #2887 then put the create inside a transaction
  holding that lodge's key, with the already-covered and overlap questions
  re-asked under it — scoping alone still let the cron race an admin, or a
  second cron container, into two overlapping leaders at one lodge.

Different lodges retain independent keys. Confirmation email is sent only after
commit and outside the transaction.

**The custodian/whole-lodge-hold amendment composes TWO tiers, and only on the
accept path (#2698).** When the officer re-sends `amendOverlappingHolds: true`,
the create and the edit take the global cohort key `pg_advisory_xact_lock(1)`
**first** and `acquireLodgeCapacityLock` second — the same order the exclusive-
hold route uses (`INV-LOCK-002`) — and re-read both the assignment row and the
blocking whole-lodge holds under them before writing the assignment and the
audited acceptance in that one transaction. The global tier is what makes the
amendment decidable: the hold RELEASE path is booking cancel's
`RELEASE_WHOLE_LODGE_HOLD_UPDATE`, which serialises on the club-wide key and
never on this lodge's, so the lodge key alone would let a hold be released
between the read and the audited acceptance of an amendment to it.

Whether that tier is taken is decided from the REQUEST, before any lock —
`amendRequested` is read off the parsed body — so the order can never invert
into lodge-then-global. The detect-and-refuse path therefore keeps the narrower
pre-#2698 topology: it writes nothing, so a hold released underneath it costs
the officer a retry rather than a wrong write, and hut-leader writes as a class
do not join the global cohort.

The other three writers, and why the guarantee is worded the way it is:

- `school-booking-request.ts` creates one assignment **per teacher** when a
  school request is approved — same dates, same lodge, deliberately overlapping
  each other, because several teachers do supervise one group together. It holds
  the lodge key (it is inside the approval transaction) but runs no overlap read,
  and must not: adding one would refuse the club's own school bookings. It is
  also the only writer that stamps `source = SCHOOL_BOOKING`, which is what takes
  those rows out of the other three writers' predicate (#2926).

  This is the exemption in the rule above, and it covers TWO cases, which is why
  the wording names the PATH rather than the relationship between the rows. The
  first is the teachers of one approval overlapping each other, by design. The
  second is easy to miss: nothing forbids two separately approved school bookings
  at the same lodge on overlapping dates, and neither approval transaction reads
  overlap, so their teacher assignments overlap too. An earlier wording said "no
  two **independently created** assignments overlap", which reads as covering the
  second case and does not — those two approvals are as independent as any two
  writes in the system.
- `[id]/pin/route.ts` rotates a PIN on the base client outside any lock. It
  cannot create an overlap — it changes no dates and no lodge — so it does not
  need the key.
- `[id]/route.ts`'s DELETE removes a row, so it cannot create an overlap either
  and still runs no overlap read. It **does** hold the per-lodge key since
  #2698, for a different reason: removing a custodian bed hold WIDENS the
  represented bed set of every overlapping whole-lodge hold (`INV-CAP-038`),
  because that exclusion is derived from the live holds at read time. That is a
  capacity move, and it ran on the base client outside any transaction until
  then. It now takes the key from the pre-lock row's `lodgeId`, re-reads the row
  under it, refuses with 409 if the row moved lodges in between, and deletes and
  audits in one transaction. **That 409 is new** — the delete's response
  contract gained one refusal, and the Hut Leaders page surfaces it as a
  page-level error rather than leaving the officer clicking Delete with nothing
  happening.

**The cron's coverage probes are a fifth decision point, and they are
deliberately NOT the same rule** (#2926). `cron-hut-leader-auto-assign` asks two
questions per (lodge, night): *is this night already covered?* — since #3818
`isHutLeaderNightCovered` from `hut-leader-night-cover.ts` (an assignment claims
the night AND its leader is staying it, `INV-DATE-031`), asked once cheaply on
`prisma` and once again on `tx` under the key; it is two reads and takes no lock
of its own — and *would this assignment overlap?*, which is the shared predicate. The
coverage probes stay **source-blind**: a school-teacher row counts as coverage,
so the job does not auto-assign a leader for a night a school group already has
teachers on site. The overlap predicate excludes those same rows **only for a
deliberate caller**: the carve-out is opt-in via `allowOverlappingSchoolRows`,
the two admin routes pass it, and the cron does not. That is not an
inconsistency, it is the two questions being different ones: coverage is
automatic and should stay out of the way when somebody responsible is already
there, while overlap is a REFUSAL and must not refuse an officer who has
deliberately decided to add a leader.

**Why the carve-out is opt-in rather than unconditional.** Applying it to the
cron as well was a reachable defect, not a theoretical one. The coverage probes
ask about ONE night, while the row the job creates spans the guest's whole stay.
Teachers 10-14 Aug; a sole adult's stay 12-20 Aug; the loop reaches 15 Aug, whose
coverage probe finds nothing; with the carve-out applied the span read over
12-20 Aug skipped the teacher rows and the job planted a CRON row across
12-20 Aug, including the school nights it is documented never to reach. Being
MANUAL-equivalent, that row then blocked officers across the whole span. Omitting
the flag restores exactly the pre-carve-out refusal for the job, so the night
stays uncovered as it did before — which is the intended behaviour, not a
regression. Both probes must keep agreeing with each
other — a locked re-ask that answered a different question from the cheap one
would make the two skips disagree.

**COVERAGE is a whole class of reader, and every one of them stays
source-blind.** The cron's two probes are the ones that can refuse an automatic
write, which is why they are named above, but `hut-leader-coverage.ts` (all of
them now through the one `hut-leader-night-cover.ts` helper, where a teacher row
is present on its school booking's nights), the
admin page's uncovered-dates panel and the `eligible-members` suggester all ask
the same "is somebody on site that night?" question, and all of them should keep
counting a teacher. The consequence to know about is a conservatism, not a
defect: on a night a school group occupies, the suggester still reports the
member as fully covered and offers no range, even though the POST would now
accept one. An officer who wants a leader beside the teachers adds the
assignment directly and is no longer refused. Anything NEW that refuses a write
on the strength of an overlap belongs behind `findHutLeaderOverlapRefusal`
rather than behind its own read.

**The custodian exemption reads the cover under the same key (#3821).** When a
clash pairs a custodian row with an ordinary one — either may be the existing
row or the proposed row the caller passes as `candidate` — the predicate loads
`hut-leader-night-cover.ts` on the client it was given and leaves out the
school nights the custodian does not cover and the ordinary row does, then
applies the one-night rule to each remaining run. Two custodians are never
exempted from each other. These are reads on the transaction client after
`acquireLodgeCapacityLock`, like the overlap read itself: no new key, no new
order, and nothing is read unless a custodian clashes with an ordinary row.
The cron passes its ordinary CRON row as `candidate` and writes no custodian;
its span is cut to the nights the member may lead (`leadableNightRun`),
re-read on `tx` under the key before the locked overlap ask.

### Composition: roster-date writers (#2586)

`lockRosterDate` is the only source of the `roster:<date>` key. Every operation
that validates guest eligibility before creating or re-attributing assignments
(admin GET auto-suggest, whole-roster Save, Regenerate, Confirm and email
selection, and kiosk
whole-roster Confirm) takes the complete order **global booking lock(1) →
immutable lodge-capacity lock → roster-date lock → authoritative re-read →
assignment rows**. Joining the booking writers' first two tiers is essential
even when no assignment exists yet: otherwise a roster Save could validate an
old stay, wait while a booking moves or a review is approved, then insert into
the previously empty partition.

Booking date/batch modifications already hold global → lodge. They now acquire
one sorted set containing every night in the old and proposed stay ranges **plus
both the old and the new CHECK-OUT dates** — since #2622 a chore row can
legitimately sit on a booking's check-out date (the departure morning), so a set
built from the half-open night ranges alone would leave that partition unlocked
and a concurrent whole-roster Save could insert into it after the modification
had already decided to clean it up. Every such caller derives its ranges through
`rosterOperationalDayRange(checkIn, checkOut)` (`roster-lock.ts`), which extends
a half-open night range to its inclusive operational-day span; the exceptional
stored assignment dates are added to the same sorted set, all before changing a
Booking or BookingGuest tuple. Guest removal and kiosk departure derive their
sets from STORED assignment dates rather than an envelope, so they cover
checkout-day rows without widening: guest removal takes global → lodge → sorted
stored roster dates before its post-lock re-read and guarded deletion. Member
guest consent and admin booking-review claims share global → lodge; guest add
shares the immutable lodge tier. Those common tiers serialize eligibility
changes with roster validation without making every booking writer enumerate
every possible roster night.

**One sorted set per call is not one sorted set per transaction (#3232).**
`lockRosterDates` sorts the dates it is given, so any two writers that each take
ONE set are safe against each other. A caller that composes two booking writes
into one transaction takes TWO sets: `runLinkedDateMove` moves a member's booking
and the booking of theirs that was relying on it for adult supervision, and each
`modifyBookingBatch` derives its own envelope. It can therefore hold a later date
from the first booking's set and then ask for an earlier one from the second
booking's — an inverted acquisition against a writer arriving from the other
direction. What makes that safe is the global key, and it is a constraint on new
writers rather than a happy accident: **every writer in the tree that acquires
more than one roster-date key holds `pg_advisory_xact_lock(1)` for the whole
transaction first** — both booking modification services, guest removal, the
kiosk departure route, and `chore-cleanup`, which is only ever called from inside
the first two. Two multi-key roster acquisitions therefore cannot interleave, and
a writer holding a single roster key cannot complete a cycle in this family. A new
multi-key roster writer that skips the global key would break this, so it must
take it.

The three roster-aware booking modification paths continue into the optional
member-night and member-credit tiers only after their roster-date set is held,
then call the same-owner hosting reconciler last. Guest removal likewise reaches
the hosting reconciler only after its sorted roster-date locks, guest deletion
and any applicable member-credit write. Thus their concrete composition is
global → lodge → roster-date → applicable member keys → coverage-group →
coverage-owner. This is
not a claim that every booking writer takes every tier: create, confirm, cancel,
membership fan-out and drain paths omit the roster and/or member keys they do
not use. The invariant is that a path which does compose them never takes a
roster-date or member key after the coverage-group or coverage-owner key.

**The coverage-group tier is different, and it is NOT ordered by that rule
(#3039).** An earlier draft of this paragraph said the tree "never takes the
coverage-group key after the coverage-owner key". That is untrue at a live site:
`inspectSameOwnerDependents` runs inside `settleSameOwnerDependentCoverage`, which
already holds the coverage-owner key, and it evaluates a same-owner dependent that
may sit in a DIFFERENT Group Trip — reaching a coverage-group key with an owner key
held. The claim was unenforceable as well as false, which is why it has been
replaced by the property that actually holds and actually makes the tier safe:

> **No transaction ever WAITS on a coverage-group key.** Every acquisition is a
> `pg_try_advisory_xact_lock` that returns immediately, and only after it succeeds
> is the blocking form called — where it is a re-entrant no-op, because an advisory
> xact lock cannot be released before commit. A lost try rolls the whole outer
> transaction back with the stable `HOSTING_COVERAGE_PARTICIPANT_RETRY` 409.

A tier nobody waits on cannot appear in a wait-for cycle, whatever order it is
taken in relative to any other family. That is why there is no deadlock. The
documented `coverage-group -> coverage-owner` order still matters, for a different
reason: the trip's membership is what decides WHICH owner keys the fan-out will
need, so taking the owner keys first would take them against a sibling set that
could still move. Order buys a stable fan-out; the fail-fast try buys
deadlock-freedom. `acquireHostingCoverageGroupKey` is the single function that
composes the two calls, and
`adult-member-hosting-coverage-lock.test.ts` censuses that no other site may.

Cleanup's own out-of-range predicate is the operational span, not the night
range: it removes rows strictly before check-in or strictly after check-out, and
its guest-level counterpart asks the same operational-day helper roster
eligibility asks (#2622, epic D-M6) against the canonical night rows. Cleanup
and eligibility therefore cannot disagree about whether a given date was
occupied, which is what makes the widened lock set sufficient rather than merely
larger.

Kiosk complete/uncomplete takes only the affected roster-date key. Departure
timestamps are not eligibility inputs, but departure cleanup also updates the
same `BookingGuest` tuple as consent decline/expiry. It therefore joins the
global, lodge, sorted roster-date, then BookingGuest order so it cannot invert
the consent writer's first two tiers and deadlock on guest-versus-roster
resources. A multi-night cleanup sorts and de-duplicates all keys before
acquiring the first one. After any wait, cleanup re-reads its targets and uses
guarded `deleteMany` predicates, so a row re-attributed by a whole-roster Save
is never deleted from a stale id snapshot.

The lock is date-wide rather than lodge-wide because `ChoreAssignment` has no
`lodgeId`. Isolation still comes from every current-row predicate requiring both
the related `Booking.lodgeId` and `ChoreTemplate.lodgeId`; the wider lock trades
some cross-lodge concurrency for one unambiguous key shared with legacy writers.
Whole-roster Save re-reads its revision, eligible guests, and active templates
after acquiring the lock and performs no mutation on a stale or invalid draft.
It then deletes removed rows and creates/updates retained rows in that same
transaction, writing both authoritative booking and guest foreign keys.
Admin chore-template update/delete takes the same lodge tier before its
post-lock re-read and tuple mutation, so deactivation cannot commit between a
roster action's active-template check and assignment write. Configuration
transfer takes its singleton first, then any selected policy-set locks, then
every existing lodge represented by the lodge-config bundle in sorted id order,
all before its in-lock re-plan. Its chore-template fingerprint and writes are
therefore protected by the same lodge tier; a newly created lodge needs no key
because its id is not visible to a concurrent roster transaction before commit.
Admin lodge create and rename take the config-transfer singleton before deriving
or writing a slug, so the bundle-slug mapping cannot acquire a new, unlocked
existing target after the import chooses its lodge keys. These writers take no
policy-set or lodge-capacity key, so they cannot invert the import's order.

Roster email **selection** uses the short eligibility transaction and rejects an
ineligible guest or inactive template before minting any token. Effective-email
and preference reads, token refresh, and provider sends remain outside that
transaction. The lock participant inventory and acquisition-order contracts
are enforced by `advisory-lock-guard.test.ts` and
`roster-lock-contract.test.ts`.

### Composition: minimum-stay policy set (#2363)

`POST /api/admin/booking-policies/minimum-stay` and the row-level `PUT` and
`DELETE` routes call `lockMinimumStayPolicySet(tx)` before their first policy or
lodge read, then re-read/validate and write inside the same transaction. The
policy set is club-sized, so one global configuration key is intentionally
preferred to per-scope concurrency: it gives every writer one unambiguous lock
order across a blue/green drain.

The additive migration also installs `MinimumStayPolicy_lock_set`, a `BEFORE
STATEMENT` trigger for INSERT, UPDATE and DELETE. A draining old colour cannot
call the TypeScript helper, but PostgreSQL takes the same
`hashtext("minimum-stay-policy-set")` transaction lock before that statement
reaches any row. New-runtime DML merely re-enters the lock it already holds.
This keeps both colours in **advisory → tuple row** order; do not move this lock
into a row trigger, which would invert old-colour order against the new routes.
A separate `BEFORE ROW` trigger manages only the integer revision after the
statement lock is held: material old-colour updates advance an unchanged token,
new `OLD + 1` CAS writes are not double-incremented, and non-material writes keep
the old token.

Configuration transfer composes two global configuration keys in one fixed
order: `config-transfer-import` **first**, then `minimum-stay-policy-set`, before
the booking-policy category re-fingerprints or replaces any rows. Live CRUD
takes only the second key, and no policy writer takes them in reverse, so this
composition cannot form a cycle. The database statement trigger re-enters the
second key during import DML.

#### Which client reads the policy set

`validateMinimumStay` (`booking-policies.ts`) takes an optional trailing `db`
that defaults to the module-level Prisma client. The rule is one line: **a
caller already inside `prisma.$transaction` MUST pass its own `tx`.** Two
callers are in that position — `modifyBookingBatch`
(`booking-batch-modification-service.ts`) and `modifyBookingDates`
(`booking-date-modification-service.ts`) — and both run the check while holding
`pg_advisory_xact_lock(1)` **and** the per-lodge capacity lock. Reading through
the module client there checks out a **second pool connection underneath both
locks**, which is the pool-starvation shape the ordering rule at the top of
`member-guest-add-policy.ts` exists to forbid: under load every connection can
end up held by a transaction waiting for a connection. Passing `tx` also gives
the check the transaction's own snapshot instead of a second, later one.

Every other caller is deliberately OUTSIDE a transaction and keeps the default:
booking create, both public group-join stages, the member group join, the two
waitlist-offer confirm paths, the advisory modify quote, and the policy-check
route. Those are pre-write checks with no lock held, so the module client is
correct and cheapest there. The residual window between such a read and the
claim that follows it is milliseconds and is the same footing every other
pre-write policy check on those paths sits on.

This is a **pool** argument, not a lock-order one: no minimum-stay policy writer
ever takes a per-lodge capacity lock, and no booking path takes the policy-set
key, so the two keyspaces are disjoint and cannot deadlock in either order.
`booking-batch-modification-minimum-stay.test.ts` and
`booking-date-modification-minimum-stay.test.ts` each pin their call site to the
transaction client so a future edit cannot silently reintroduce the second
connection.

### Composition: adult-member hosting policy set (#2364)

#### The hosting policy-set key: admin route, configuration transfer and trigger

`PUT /api/admin/booking-policies/adult-member-hosting` calls
`lockAdultMemberHostingPolicySet(tx)` before its first policy or lodge read, then
compare-and-swaps on the revision it read inside the same transaction. The set is
one club row plus at most one row per lodge, so a single global configuration key
is deliberately preferred to per-scope concurrency.

The #5572 after-deploy re-queue (`pnpm run hosting:review-only-group-trip-recheck`,
`requeueReviewOnlyGroupTripCoverage`) holds the key too. It takes the blocking
form first in its own transaction, before it reads a policy, booking or queue
row, and takes no other key, so it adds no order: it waits behind a policy edit
or a member merge and they wait behind it. Its transaction limit outlasts
merge's; if it still times out it has written nothing and is run again.

Configuration transfer composes three global configuration keys in one fixed
order: `config-transfer-import`, then `minimum-stay-policy-set`, then
`adult-member-hosting-policy-set`, all before the booking-policy category
re-fingerprints or replaces any row. Live CRUD takes exactly one of the last two
and never both, and no writer takes them in another order, so the three cannot
form a cycle.

After them configuration transfer takes the affected lodge keys in lexical order,
then the subscription-category fee-schedule keys its bundle touches, sorted by
id (#5248). The fee-configuration route takes only fee-schedule keys, so this
order cannot invert either.

The `AdultMemberHostingPolicy_lock_set` `BEFORE STATEMENT` trigger takes the same
key ahead of any tuple lock. Its purpose differs from the #2363 one it copies:
that trigger exists because a draining old colour already wrote
`MinimumStayPolicy` and could not call the TypeScript helper, whereas this table
was created by its own migration and has no old-colour writer at all. It is kept
so the ordering holds unconditionally — for operator psql and for any future
colour — rather than only for the code paths that exist today. A separate `BEFORE
ROW` trigger manages the revision after the statement lock is held, and is
stricter than its sibling: a material update must present `OLD + 1`, and a
non-material one keeps the token so a no-op cannot invalidate somebody's open
editor.

#### Which client reads the hosting policy

`loadAdultMemberHostingPolicy` (`adult-member-hosting-review.ts`) takes the same
optional trailing `db` as `validateMinimumStay`, under the same one-line rule: **a
caller already inside `prisma.$transaction` MUST pass its own `tx`.** Every
enforcement site is in that position, because the hosting review is reconciled
inside the booking write itself — booking create (all three services plus the
split child), `modifyBookingBatch`, `modifyBookingDates`, `adminShiftBookingDates`,
the guest-add route, the guest-removal service and the waitlist confirm — and all
of them hold `pg_advisory_xact_lock(1)` and/or a per-lodge capacity lock while
they do it. Reaching for the module client there would check out a second pool
connection underneath both locks, which is the pool-starvation shape the ordering
rule at the top of `member-guest-add-policy.ts` forbids.

The one caller that keeps the default is the booking-create route's
pre-transaction check for an admin on-behalf confirmation, which runs before any
transaction is opened. This is a pool argument, not a lock-order one: no hosting
policy writer takes a per-lodge capacity lock and no booking path takes the
policy-set key, so the keyspaces are disjoint and cannot deadlock in either
order.

#### Same-owner coverage takes a per-owner key (#2576)

`SAME_BOOKING_OWNER` makes one booking's compliance a function of ANOTHER booking's
rows, so it gets its own advisory-lock family: `hosting-coverage-owner`, keyed on the
booking OWNER.

**An earlier version of this section argued the opposite, and it was wrong.** The
argument was that coverage is same-lodge by definition (§4), so "every path that can
confirm a booking and every path that can remove exact-night attendance already takes
`acquireLodgeCapacityLock` for that lodge", leaving two interacting writers always
contending for the same per-lodge key. When #2576 introduced the owner key, that was
false in both directions:

- `booking-cancel.ts`'s four claim transactions took `pg_advisory_xact_lock(1)` and
  not `acquireLodgeCapacityLock`;
- `booking-create.ts` and the guest-add route took `acquireLodgeCapacityLock` and
  not `pg_advisory_xact_lock(1)`.

Those different keys at READ COMMITTED left the named create-versus-cancel race
open. #2593 later made the allocation-participating confirmed-create and cancellation
paths compose global → lodge. That later overlap does not retire the owner key:
coverage is a cross-booking, per-owner invariant, and participant/member/queue
producers do not all share those tiers. The coverage-owner key remains the
authoritative common serialisation point and stays last.

The invariant is per-OWNER, so the key is the owner — the same reasoning that gave
`lockBookingMemberNights` its own family, because per-lodge locks cannot serialise a
per-member invariant. `lockHostingCoverageOwner` is taken by every reader and writer
of same-owner cover:

- `evaluateBookingAdultMemberHosting`, before it reads another booking as cover
  (and only when `SAME_BOOKING_OWNER` is actually enabled);
- `settleSameOwnerDependentCoverage`, before it reads cross-booking dependents;
- `enqueueOwnHostingCoverageReevaluation`, the seam the confirming paths use instead
  of evaluating (it still queues under `SAME_BOOKING`; only the owner lock is
  conditional on `SAME_BOOKING_OWNER`);
- `enqueueHostingCoverageReevaluationForMember`, the §8 membership-lifecycle fan-out,
  which collects the affected booking owners and takes their keys together through
  `lockHostingCoverageOwners`, in sorted owner-id order.

**Acquisition order: the coverage-owner key is last among the application locks a
caller actually takes, and since #3039 it is the second of the last two.** It
follows `pg_advisory_xact_lock(1)`, `acquireLodgeCapacityLock`, roster-date locks,
`lockBookingMemberNights` and member-credit locks wherever those families
participate, and it follows the per-TRIP `hosting-coverage-group` key — see "Group
Trip coverage takes a per-trip key, above the owner key" below. This paragraph
said "always last" until #3039 added that key; the sentence was rewritten rather
than left standing, because an ordering claim that no longer describes the tree is
what makes the next lane compose a new key on the wrong side of it. The roster-aware batch,
date and admin-shift services therefore use global → lodge → sorted roster dates →
member-night (when the party contains linked members) → member-credit (when the edit
writes credit) → coverage-owner. Guest removal has no member-night guard and omits
that tier; create, confirm, cancel, membership fan-out and drain paths omit the
roster and/or member tiers they do not use. This is one partial order with optional
tiers, not a claim that every path takes the complete chain. Several owners are
locked in sorted order, the same discipline the member-night lock uses. Postgres
advisory locks are re-entrant per session, so a transaction that takes the same
owner key twice (the evaluator and then the settle step) pays nothing for the
second acquisition.

A club that has not enabled the scope never takes the key: every caller resolves the
lodge policy first and skips the lock.

`settleSameOwnerDependentCoverage` reads through the CALLER's `tx` for the same
reason every other hosting read does, so it sees that transaction's own writes and
the committed state of everything else.

#### Same-owner coverage: the drain and incident reconciliation

The DRAIN starts outside the authoritative transaction. `HostingCoverageReevaluation`
rows are written inside that transaction — the change and the obligation to look at
its consequences commit or roll back together — and
`drainHostingCoverageReevaluations` starts only after it commits, so it re-reads
COMMITTED facts. Each bounded queue item then gets its own short transaction: the
transaction-scoped owner lock must stay held through the reconciliation reads and
incident writes. Email remains outside that item transaction and is sent only after
it commits. `settleHostingCoverageAfterCommit` is the wrapper the mutation paths call
for that, and it never accepts a caller's `tx`;
`adult-member-hosting-call-sites.test.ts` asserts so tree-wide.

Incident reconciliation composes one additional fixed chain. It first attempts the
adult-member hosting policy-set key so a policy demotion cannot race a fresh urgent
incident. This drain acquisition is deliberately non-blocking: member merge may hold
the key for its whole long transaction, while Prisma's default short transaction
deadline includes lock wait. On contention the item transaction returns before any
lifecycle lock, payload read, reconciliation or notification claim, then the worker
exact-token releases Q, clears its lease and reverses the claim-time attempt. The
same invocation's `seenIds` prevents a hot loop, while merge's post-commit drain can
claim the item immediately; repeated cross-worker contention therefore delays work
without exhausting `maxAttempts`. Errors after acquisition remain poison-item
failures and retain ordinary attempt accounting. A queue claim is only an in-memory
snapshot: member merge may re-point its
owner and FK-less actor after the claim commits. The drain therefore takes the
sorted, unique `member-lifecycle:<id>` keys for the claimed owner and actor, then
locks those same `Member` rows `FOR KEY SHARE`, and only then re-reads the complete
queue payload through Prisma with exact `id + claimToken + processedAt: null`.
Every later read uses the refreshed owner, actor, lodge, nights, cause, source and
reason; a missing exact claim performs no work.
The dependent-id read remains deterministically capped at 25, so absence from that
list is never treated as proof that the source booking was cancelled. While the
same policy/lifecycle/Member locks are held, the drain reads the refreshed source id
directly and applies the shared terminal-attendance predicate: only a missing,
soft-deleted, `CANCELLED`, or `BUMPED` source receives the `BOOKING_CANCELLED`
incident resolution. Every extant non-terminal lifecycle stays unresolved even if
it sorts beyond the bounded fan-out.
If the refreshed owner/actor set differs from the set locked by that transaction,
the drain performs no reconciliation and starts a new transaction from the
refreshed payload. This avoids acquiring a newly discovered id out of sorted order
and also covers a second merge of the first survivor. After three unstable reads
the exact claim is failed for a later sweep instead of processing an unfenced id.

The advisory tier is the merge handshake for a queue row that already exists; its
later Member row lock is too late. Member merge takes the hosting policy-set key and
then sorted member-lifecycle keys at transaction entry, before it re-points
relations. If drain wins, merge waits and later re-points the drain's committed
incident effects. If merge already re-pointed the persisted queue row, the typed
queue re-read sees the survivor. The composed order is **policy-set → sorted
member-lifecycle → sorted Member KEY SHARE → exact queue re-read → coverage-owner**.
Member merge joins the first two tiers in that same direction;
every other member-lifecycle participant omits the policy key. Policy writers take
no lifecycle, Member-row or coverage-owner lock, so no counterpart reverses this
chain. The queue read is deliberately not a `FOR UPDATE`: no queue tuple lock is
held while the member tiers are acquired, so there is no queue → Member inversion.

Ordinary producers close the new-row side of that handshake at each high-level
enqueue seam (#2597). **Each seam reads the lodge's resolved hosting mode first and
returns before acquiring anything when that mode gives it nothing to do** (#2623 T5).
Every seam shares one threshold, `hostingModeIsActive`: it returns early only when
the mode is neither `ENFORCED` nor `ADMIN_REVIEW_REQUIRED`. That covers
`reconcileAdultMemberHostingReviewWithSiblings`, `enqueueOwnHostingCoverageReevaluation`,
the active-lodge filter in `enqueueHostingCoverageReevaluationForMember`, the
single-booking branch of `settleSameOwnerDependentCoverage` and the member-merge
plan. The confirming seam once stopped at `ENFORCED`, on the reasoning that only an
enforcing lodge acts on queue work. A review-only lodge does too: the drain
re-reconciles and re-stamps the review snapshot there, opening no incident, and the
kiosk reads "no queued row" as "nothing changed" at either active mode
(`INV-HOST-045`). Narrowing any seam back to `ENFORCED` would let a review-only
kiosk show cover nobody re-checked.

That gate is a correctness statement as well as a cost one: with the mode inactive
the evaluator takes no coverage-owner advisory key and neither the sibling fan-out
nor the same-owner settle step is reachable, so there is no ordering left to protect
— while without it, a club with hosting `DISABLED` paid a row lock on every booking
write and could be refused with the fixed `HOSTING_COVERAGE_PARTICIPANT_RETRY` 409 by
a concurrent member-lifecycle writer, for a rule it does not use. A club that enables
the rule concurrently is covered by the policy write's own enumerate-and-enqueue
reconciliation under the policy-set key — and the un-fenced return the gate takes
passes `failFastCoverageOwner`, so if the rule does turn on between that read and the
reconciler's own one call deeper, the coverage-owner key is acquired with
`pg_try_advisory_xact_lock` and the caller gets the stable retry 409 rather than a
blocking wait taken inside its booking transaction. That path can write no queue row:
it holds no participant proof, and every queue write demands one.
Once the mode is active, before any coverage-owner key they plan the exact source
booking owners plus the non-null actor, sort and de-duplicate the ids, and lock those
`Member` rows in one `FOR KEY SHARE NOWAIT` statement. They then verify typed Member
existence and re-read each source booking's authoritative owner and lodge. A missing
participant, `55P03`, changed source attribution, or final queue owner/actor outside
the runtime-issued exact proof throws the fixed
`HOSTING_COVERAGE_PARTICIPANT_RETRY` 409 and rolls the caller's complete outer
transaction back. Interactive callers tell the operator to reload before retrying
and to check payment status where applicable; automated callers retain their
existing retry/redelivery boundary.

#### Same-owner coverage across accounts: the participant fence (#3039)

**Since #3039 that fence spans OTHER ACCOUNTS, which widens one counterpart
interaction and it must be declared rather than discovered.** Under
`SAME_GROUP_TRIP` the fence's planned source set is the changed booking plus every
dependent booking in its Group Trip, so the one `FOR KEY SHARE NOWAIT` statement now
locks up to `GROUP_TRIP_COVERAGE_DEPENDENT_LIMIT` + 1 `Member` rows belonging to
people the actor has no relationship with.

`FOR KEY SHARE` is self-compatible, so this does NOT serialise two trip members
editing their own bookings concurrently — that was the reason for choosing it and it
still holds. It DOES conflict with `FOR UPDATE`, and the standing-subject barrier
`lockHostingCoverageMemberLifecycleTarget` takes `FOR UPDATE NOWAIT`. So the widened
set creates a two-way interaction that did not exist before:

- an admin **deactivating, archiving, deleting or merging any member of a Group
  Trip** can be refused with the stable retry 409 by an unrelated member's booking
  edit in that trip;
- and the reverse: a member's booking edit in a trip can be refused while such an
  admin action holds one of the trip's `Member` rows.

Both are transient, both are the stable `HOSTING_COVERAGE_PARTICIPANT_RETRY` 409
telling the caller to reload, and neither can half-write: the whole outer transaction
rolls back. It is the accepted cost of the epic's requirement that the queue name
every affected sibling owner in bounded form — an item naming a `Member` row this
transaction never locked is exactly what
`assertHostingCoverageQueueParticipantsLocked` exists to refuse. The bound matters
here as well as in the queue: it is what stops a trip-sized fence becoming a
lodge-sized one. A club that has not enabled `SAME_GROUP_TRIP`, and any booking in no
trip, locks exactly the rows it locked before.

That proof is a capability, not a plain value: `acquireHostingCoverageQueueParticipantProof`
registers each object it returns in a module-private `WeakSet`, and
`assertHostingCoverageQueueParticipantsLocked` rejects anything absent from it, so a
structurally identical object literal cannot stand in for a locked participant set.
**`acquireHostingCoverageQueueParticipantProof` can never issue a proof it did not lock
for.** A client that cannot execute the lock statement (no `$executeRaw`) is refused
with `HostingCoverageParticipantFenceUnavailableError` rather than being handed an
unlocked proof; that error is deliberately *not* the retryable
`HOSTING_COVERAGE_PARTICIPANT_RETRY` 409, because it reports a wiring fault that no
amount of retrying can clear.

That guarantee is scoped to the acquire seam, and deliberately so: the module's second
proof-minting export, `proveMemberMergeHostingCoverageParticipants`, takes no lock of
its own. It exists because member merge acquires its participants separately, through
`withMemberMergeParticipantRows`, and then attests to that acquisition. Both
sides pass plain `readonly string[]`, so **nothing at the type level ties the attested
ids to the ids actually locked** — on that half the invariant is a convention its one
caller (`member-merge.ts`) currently keeps, not a structural guarantee. A second
merge-like path that hand-built `lockedMemberIds` would obtain a proof the whole
downstream chain trusts, with no row lock ever taken. Brand that return type before
adding one.

A double standing in for this client must model **both** under-lock reads, not just the
lock: `member.findMany` for the existence/order re-read, **and** `booking.findMany` for
the owner/lodge re-read behind the `sourceFingerprint` drift check. Modelling only the
first leaves the second returning nothing, which the fence correctly reads as drift and
reports as an unexplained 409. `src/lib/__tests__/support/hosting-participant-fence-double.ts`
provides both; `src/lib/__tests__/adult-member-hosting-queue-participants.test.ts` shows
the minimal shape. Narrowing a double is not a licence to disable the fence for the call
sites that double reaches. That rule is now enforced on the source itself and not only
in behaviour: `adult-member-hosting-queue-participants.test.ts` asserts that every
`issueProof` inside `acquireHostingCoverageQueueParticipantProof` sits *after* the
`FOR KEY SHARE NOWAIT` statement, so a future early return placed above the lock fails
the suite even if it is shaped differently from the one #2619 removed.

Because `HostingCoverageParticipantFenceUnavailableError` deliberately carries no `code`,
the four boundaries that re-throw only `HOSTING_COVERAGE_PARTICIPANT_RETRY` and turn
everything else into an operator warning — the Xero link, push and contact-import routes'
subscription-history refresh, and the shared `recordLinkedContactSubscriptionSyncError` —
report it as a partial-success warning rather than failing the request. That is a
consequence of keeping the wiring fault out of the retryable 409 hierarchy, which is
correct: no amount of retrying grows a client a `$executeRaw` method, so a 409 there would
invite an endless loop. It is unreachable in production, where every Prisma client and
transaction client exposes `$executeRaw`. It is recorded here because it is the one path
on which a wiring fault would be logged rather than surfaced.

The member-standing fan-out adds a subject fence before even its first candidate
read or empty-fan-out return. `enqueueHostingCoverageReevaluationForMember` locks
the member whose standing changed `FOR UPDATE NOWAIT`; `FOR NO KEY UPDATE` is
deliberately insufficient because a `BookingGuest.memberId` FK check takes
`KEY SHARE`. A contended or missing subject therefore raises the same fixed retry
and rolls the complete outer standing mutation back. Centralising the fence in
the shared fan-out covers deactivation, archive, cancellation, consent,
subscription and account-deletion writers rather than relying on one route to
remember it.

**That subject barrier is deliberately NOT gated on the hosting mode, and it is the
one exception to the paragraph above** (#2623 T5). The participant fence inside the
same function already is gated — the per-lodge active-mode filter returns before any
proof is acquired — but the barrier sits above it and runs for every club, because
it is the shared standing-subject fence rather than a hosting-coverage one: it is
what makes a concurrent booking-request linked-member hold and a deactivation
mutually exclusive, which is the identity-safety contract stated below ("independent
of the lodge's hosting consequence"). A club-wide `ENFORCED` gate was written above
it while implementing #2623 T5 and real PostgreSQL refuted it — the mode-parameterised
hold/deletion interleavings in `adult-member-hosting-queue-merge.realdb.test.ts`
failed for `DISABLED` and `ADMIN_REVIEW_REQUIRED`, because a deletion could then
deactivate the member and unlink the guest underneath a hold that had already read
them as active. `adult-member-hosting-call-sites.test.ts` now asserts the ABSENCE of
a mode read above that barrier, with the reason, so it is not "finished" later.

The acquisition is deliberately per seam, not a transaction-wide pre-plan. A bulk
transaction can call a fan-out more than once, so compatible Member key-share locks
alone would still let two transactions hold different coverage-owner keys and wait
on one another's later key. Each ordinary seam therefore also tries its sorted
coverage-owner keys with `pg_try_advisory_xact_lock` before re-entering the blocking
helper. A later conflict fails immediately and rolls back the earlier work too. This
keeps the existing #2600 order: global → sorted lodge keys → sorted roster dates →
applicable member keys → participant Member rows → coverage-owner. It does not add a
late member-lifecycle key or source-Booking row lock, either of which would invert a
counterpart writer.

The lodge-only booking-request hold takes the other side of that row protocol. After
its canonical lodge key it re-reads the transaction-current request link snapshot,
locks the exact sorted and de-duplicated linked `Member` ids `FOR KEY SHARE`, and
then re-reads those rows through Prisma while the locks are held. Every linked row
must still exist, be active and be unarchived. The request's optimistic `version` is
part of the later claim, so a link edit between the read and claim rolls the hold
back instead of creating guests from a stale snapshot. Hold-first makes a concurrent
standing fan-out's `NOWAIT` fail safely; after retry the newly committed guest is in
the candidate set. Standing-first makes the hold wait at `KEY SHARE`, then observe
the committed inactive/archive state and return the same safe 409 before any owner,
booking or guest is created. That refusal is independent of the lodge's hosting
consequence (`DISABLED`, `ADMIN_REVIEW_REQUIRED`, or `ENFORCED`), so review policy is
not an identity-safety backstop. Account deletion inherits this shared protocol
after its existing global → affected-lodge → member-lifecycle prefix. No late
lifecycle or source-Booking lock is added; the hold order is lodge → sorted linked
Member rows, and the standing order is its existing prefix → subject Member → queue
participants → coverage-owner.

#### Member merge, the fence's blocking counterpart: one savepoint and a bounded wait (#2623 T6, #4876)

Member merge owns the blocking counterpart. Its relation moves, collision
resolvers and hosting plan run in the same savepoint as the participant lock
(#4876). That lock takes master, loser and every ancillary queue owner `FOR
UPDATE`, all at once. If one row is busy the savepoint rolls back, releasing
every row the attempt wrote, and merge waits for that one row holding none of
them. It re-plans under the rows once it holds them; a new guest, booking,
owner or lodge that changes the participant fingerprint returns the merge's
existing safe 409 rather than acquiring another row late. Every attempt
try-locks a lodge the guest-row derivation newly sees
(`lockPartnerShareLodgesAppearedSincePrefix`) before the moves; a miss does
not wait. The first attempt does not adopt those ids, so a guest row that
landed in a lodge the opening prefix never locked is still
`partner_share_lodge_drift` (#2672). A retry adopts them (#4876). A lodge
that appears after that re-derivation is still drift.

**Merge waits for those rows, but only for `MEMBER_MERGE_PARTICIPANT_LOCK_TIMEOUT_MS`
(10s)** (#2623 T6). It waits rather than failing at once because merge is
irreversible admin work and a short overlap with an ordinary writer should still
succeed. What was wrong was the wait being unbounded *while holding*: the merge
transaction still holds the adult-member hosting policy-set advisory key here, and
its `FOR UPDATE` on up to `HOSTING_COVERAGE_MEMBER_FANOUT_LIMIT` (50) THIRD-PARTY
owners blocked every FK write naming them, so an uninvolved booking-create or
guest-add waited behind the tail of a merge, for as long as the merge transaction's
own `timeout: 120_000` allowed.

**Since #4855 merge never waits for one of these rows while holding another, and
since #4876 it never waits for one while holding any row that attempt wrote**
("Merge never holds a Member row while waiting for another (#4855)" below).
Since #4860 the attempt is no longer Member-only: a wait for one of the
duplicate's bookings spends this same 10s budget
("Merge never holds one of the duplicate's bookings while waiting for another
(#4860)" below). Each
attempt opens a savepoint, runs the moves and the plan, then one sorted
`SELECT 1 … FOR UPDATE SKIP LOCKED`, counted rather than read (`INV-OPS-001`).
When it locks every id, the savepoint is released and merge holds the rows and
the writes. Otherwise a row-by-row `SKIP LOCKED` probe finds the first row it
skipped, the savepoint is rolled back — releasing the Member rows and every row
the moves wrote — and merge waits for that row alone (`FOR UPDATE`, in a second
savepoint, under `set_config('lock_timeout', <what is left of the 10s>, true)`),
rolls that back too and tries again. The deadline is read from a monotonic clock before each
attempt, so the loop either takes every row or spends the budget; it cannot spin. A busy
credit-ledger key (#4517, M5c) is the one retry with no row wait: the attempt rolls back
and pauses 50 ms, so it polls that key at most once per 50 ms until the budget is gone, and a
budget spent by that pause refuses `merge_credit_ledger_busy`, never participant drift.
Rolling back to a savepoint restores the `lock_timeout` in force before it, so the
rest of the merge transaction's locks (sorted coverage-owner keys, the loser
delete) keep their own unmapped failure semantics, including a `lock_timeout` an
operator sets at the database or role level (#2623 F4 measured why neither `0`
nor `RESET` is a safe undo). A row that has disappeared, or a wait that runs out
of budget (`55P03`, the code `NOWAIT` raises), lands on
`HostingCoverageParticipantRetryError`, which merge converts into its existing
"participants changed, nothing was saved, re-run the preview" 409. While it waits
merge holds none of the rows, so it no longer blocks the FK writes of the
third-party owners in the meantime. **The cost, accepted:** a key share does not
queue behind a waiting `FOR UPDATE`, and now merge must find every row free at
the same instant. So steady key-share traffic on several participant rows at
once (an active survivor and busy owners) can make merge return its 409 after
10s where the old blocking statement, which kept each row once it had it, might
have finished. The operator re-runs the merge; never holding one row while
waiting for another is what removes the deadlock. Since #3377 one connection in this deployment
does carry a `lock_timeout` — the `migrate` service's, described under
["The migration lock timeout"](#the-migration-lock-timeout-3377) below — but that
service runs `prisma migrate deploy` and no application code, so it never reaches
this helper. Both halves — that it stops, and that it still waits — are proven against
real PostgreSQL in `adult-member-hosting-queue-merge.realdb.test.ts`. Only then does it refuse
any row still naming the duplicate (#4855), take the sorted coverage-owner
keys, sweep both live queue pointers (`memberId` and the FK-less `actorMemberId`),
fold those late counts into the existing relation totals, enqueue actorless
merge-generated `SYSTEM_CHANGE` work under the private exact proof, and delete the
loser. `MEMBER_MERGED` remains the Full Admin attribution. If ordinary enqueue wins,
merge waits at `FOR UPDATE` and the late sweep carries the committed row forward; if
merge wins, the ordinary `NOWAIT` fails before writing. No obligation is cascaded
away and an `OFFICER_OVERRIDE` cause/reason is never replaced by merge's generic
fan-out.

#### Same-owner coverage: drain claims and the owner-notification lease

Concurrency inside the drain is handled by expiring, opaque-token claims rather than
long-lived locks. Items are claimed **just in time, one at a time**, not leased as a
serial batch: a later row therefore gets its full lease when its work actually starts.
The drain excludes every id it has already attempted, so releasing one transient
failure cannot let the same invocation immediately reclaim it and burn the remaining
attempt budget. A queue item is claimed by an `updateMany` guarded on
`processedAt: null`, the `attempts` value just read, and either no current token or an
expired token. The claim atomically writes a fresh random token and 15-minute expiry
while incrementing `attempts`. Completion and failure both match that exact token;
once an expired claim has been reclaimed, its stale worker can neither mark the item
processed nor clear the replacement claim or overwrite its `lastError`. A crashed
worker therefore burns one attempt, but cannot burn another or be retried until its
lease expires. A worker that loses either completion or failure fencing reports a
lost claim rather than a processed item.

Owner notification uses a separate 15-minute delivery lease with the same exact
claimant rule: claim writes an opaque token, and completion/release must match that
token as well as the incident and state key. Immediately before transport, a guarded
update renews the lease timestamp only if the incident is unresolved and unnotified
and the incident/state/token are still exact. Fresh, exact-boundary and
expired-but-unreclaimed owners therefore continue; if a successor races the old
token, both serialize on the incident row and only one guarded update wins. One final
exact read at the renewed timestamp then freezes the booking recipient plus the
uncovered nights from the incident's evidence. A stale/resolved/reclaimed claim
sends nothing, and the delivery never re-reads
`Booking.adultMemberHostingReview`, which may already describe a later state. A
successful transport stamps `notifiedStateKey`. Missing recipients and
intentional suppression are terminal while the officer incident stays open; an
unreadable booking `noEmails` flag is transient, releases the exact notification
lease, and fails the exact queue claim for a later outbox retry. The email provider
call stays outside every database transaction. That leaves one unavoidable interval
after the final token read in which state can move before the provider call; closing
it would hold a transaction across email delivery. There is a second unavoidable
at-least-once ambiguity after transport: if the provider accepts the message and the
process dies before `notifiedStateKey` is stamped, the expired lease is retried and
can send a duplicate. The provider exposes no idempotency key, while stamping before
transport would make the same crash lose the notice permanently. The contract is one
active exact claimant per renewed lease and one durable success stamp per
transition, not exactly-once provider delivery. The
one-active-incident-per-booking rule uses the partial unique index
`HostingCoverageIncident_active_booking_unique` (a concurrent second opener loses
on the index and folds into the winner). No new key is added to the lock-ordering
table.

#### Group Trip coverage takes a per-trip key, above the owner key (#3039)

`SAME_GROUP_TRIP` (#3038) makes one booking's compliance a function of a booking on
ANOTHER ACCOUNT, so it gets its own advisory-lock family: `hosting-coverage-group`,
keyed on `GroupBooking.id`.

**The owner key cannot do this job, and #3038 said so at the point where it declined
to invent half of one.** The owner key is `Booking.memberId` — the DEPENDENT's own
account. Every Group Trip source belongs to somebody else, so two transactions
changing two different bookings in one trip hold two DIFFERENT owner keys and are
not serialised by them at all; at READ COMMITTED each can then observe a state the
other has already invalidated, one removing the last qualifying adult while the
other reads that adult as cover, with the outcome decided by commit order. That is
the non-determinism #2576 §9 forbids, one account further out.

**Not the lodge key, and not the organiser.** One lodge holds many unrelated trips,
so a per-lodge key would serialise all of them against each other for a rule that
concerns one party. The organiser's member id is a person, who may hold other
bookings in no trip. `joinCode` is a credential and never an identity. The
contention domain is the trip, so the key is the trip (`INV-LOCK-001`).

**Order: group BEFORE owner — and the order is about a STABLE FAN-OUT, not about
deadlocks.** The composed order at a booking writer is global →
lodge → roster-date → member-night → member-credit → queue-participant
`Member FOR KEY SHARE NOWAIT` rows → **coverage-group** → coverage-owner, with every
path omitting the tiers it does not use. Group first because the trip's membership is
what decides WHICH owners the reconciliation fan-out will name: the owner set is not
known until the trip key is held, so taking the owner keys first would take them
against a sibling set that could still move. This is why the owner key's "always
last" is now "the second of the last two" everywhere it was stated.

**That order is not a global invariant, and must not be written as one.** One live
site takes the group key with the owner key already held:
`settleSameOwnerDependentCoverage` holds coverage-owner and calls
`inspectSameOwnerDependents`, which evaluates a same-owner dependent booking that may
sit in a DIFFERENT trip, and that evaluation takes that trip's key. It is harmless
— see the fail-fast paragraph below, which is the whole reason — but a document
claiming the reverse order never happens would be claiming something the tree
contradicts, and the next lane composing a new key would compose it against a rule
that is not real.

**Every acquisition is tried fail-fast before it is taken blocking**, and here that
is the primary form rather than hardening. A trip key is shared with other accounts,
so a blocking wait is one member's booking transaction stalled by another member's
edit — and, worse, one transaction can legitimately need two trip keys (a booking in
one trip whose same-owner dependent sits in ANOTHER trip), which sorting within a
single call cannot order. `pg_try_advisory_xact_lock` turns that hold-and-wait edge
into an immediate loss: the caller rolls its WHOLE outer transaction back and answers
the stable `HOSTING_COVERAGE_PARTICIPANT_RETRY` 409. The blocking call that follows
is re-entrant on the same session, so it costs a round trip and no wait; it is
retained because it is the acquisition the lock inventory recognises, and because on
a client with `$executeRaw` but no `$queryRaw` it is the call that actually takes the
key. Several trips within one call are taken in sorted order, the same discipline the
owner and member-night keys use.

**This, and not the acquisition order, is the deadlock argument for the coverage-group
tier, and it is a STRONGER guarantee than an order could give.** The try never waits;
an advisory xact lock cannot be released before commit; so the blocking call after a
successful try is a re-entrant no-op. Therefore **no transaction ever waits on a trip
key at all**, and the coverage-group tier cannot appear in a wait-for cycle regardless
of where it is taken relative to any other family. Delete the try from
`acquireHostingCoverageGroupKey` and a real deadlock exists: T1 (a drain item for
owner M1, trip G) takes group(G) and blocks on owner(M1), while T2 (a writer on M1's
booking in trip H) takes group(H), wins owner(M1), and reaches group(G) through
`inspectSameOwnerDependents`. PostgreSQL kills one with `40P01`, which is neither
`55P03` nor the retry error — so it surfaces as a raw 500 rather than the stable
409. `acquireHostingCoverageGroupKey` is the ONE function permitted to acquire this
key, precisely so that `if` exists in exactly one place; the census in
`adult-member-hosting-coverage-lock.test.ts` fails on any other acquisition site and
on the deletion of that `if`.

**Plan, then lock, then re-verify, then retry.** The trip's dependent bookings are
planned BEFORE the participant fence, because the fence has to lock every owner the
queue will name and those owners are exactly what the plan discovers — so the plan is
necessarily unlocked, and therefore a hypothesis. `lockAndVerifyGroupTripCoverageDependents`
takes the trip key and re-reads the same bounded, ordered set; a changed fingerprint
(booking id, owner or lodge) is the stable retry rather than a guess. This is the
same protocol `enqueueHostingCoverageReevaluationForMember` uses for its own
candidate set, deliberately, because a second protocol for one hazard is a second
thing to get right. Rereading WITHOUT the shared key would not do: that is the case
#3039 was opened to close.

**Where the key is taken.** `evaluateBookingAdultMemberHosting`, before it reads a
sibling booking as cover, and only when the lodge has `SAME_GROUP_TRIP` enabled and
the booking resolves to a trip; and the two enqueue seams,
`reconcileAdultMemberHostingReviewWithSiblings` and
`enqueueOwnHostingCoverageReevaluation`, which take it before the owner key and hold
it across the fan-out. Both spellings are minted only in
`adult-member-hosting-coverage-lock.ts`, registered in
`SCOPED_ADVISORY_LOCK_INVENTORY` (`INV-LOCK-003`), and taken by no other module. A
club that has not enabled the scope never takes the key, and neither does an ordinary
booking at a club that has: a booking in no Group Trip has no key to take.

**Compatibility with #3038's write-skew argument.** That child established that the
eleven writers which can add or remove group cover all already hold
`pg_advisory_xact_lock(1)` AND the per-lodge key, and that a trip is confined to one
lodge, so the two-member skew cannot occur today. The trip key orders the fan-out
#3039 introduces; it does not plug a hole #3038 opened. **A lane that later narrows
one of those writers off the global key onto a scoped key must take the trip key
first**, or it re-opens the skew that serialisation is currently preventing.

**Group cover is same-lodge by construction, which is why the mode gate needs no
group widening.** Every group read composes `groupTripMembershipWhere` INSIDE the
shared coverage envelope, whose first clause is `lodgeId: booking.lodgeId`. So a
Group Trip sibling that can supply or receive cover is always at this lodge, under
this lodge's policy, and the changed booking's own resolved mode speaks for the whole
trip. A #738 split sibling is different — `hostingSiblingWhere` carries no lodge
clause — which is why #3209 teaches the same gate to consider a related booking's
lodge. The two are independent: #3209's widening is correct, and a group clause
beside it would be dead code no group read could exercise.

**The fan-out itself, and what the actor is told**, are `INV-HOST-046` rather than a
locking rule, and are stated there: one bounded item per dependent booking naming
that booking as its own source, cause `SYSTEM_CHANGE`, no refusal of any kind, and no
sibling identity in the actor's answer.

#### The trip's cover-invalidation revision rides the trip key (#5239)

The kiosk shows cover resting on a Group Trip sibling only while the booking's
hosting snapshot carries its trip's current `GroupBooking.coverageInvalidationRevision`
(`INV-HOST-045`). **No advisory key is added, moved or re-ordered**
(`INV-LOCK-001`..`INV-LOCK-003`); the protocol is two statements placed under the
existing per-trip key, plus the merge's bump below:

- **The increment is a database trigger, not application code.**
  `AuditLog_bump_group_trip_coverage_invalidation` fires AFTER INSERT of a
  `booking.hostingCoverage.groupTripFanoutTruncated` row on a `GroupBooking`, and
  updates that trip's row in the inserting transaction. The only writer of that audit
  row is `reportGroupTripDependentCeilingBound`, called by
  `settleGroupTripDependentCoverage` after `lockAndVerifyGroupTripCoverageDependents`
  took the trip key, so the bump is made under the key and rolls back with the
  fan-out. A deployed old colour writes the same row the same way, so it bumps too.
- **The read is inside the evaluator's trip-key callback.**
  `evaluateBookingAdultMemberHosting` reads the revision immediately after
  `acquireHostingCoverageGroupKey` and before any sibling is read as cover. The key
  is fail-fast, so an evaluation never waits on, and never reads under, an
  uncommitted bump: either the truncating fan-out committed first (the evaluation
  reads its revision AND its booking changes), or it waits for the evaluation and
  its bump leaves the stamp behind. The stamp can be older than the facts, never
  newer. `kiosk-group-trip-freshness.realdb.test.ts` forces both orders.

**A member merge moves the revision too.** Merge has no Group Trip fan-out, so
`enqueueMemberMergeHostingCoveragePlan` increments the revision of every trip the
merged person attends at a lodge that shows sibling cover (`policyShowsGroupTripCover`,
trip identity by the fan-out's `readGroupTripIdentity`), in one `updateMany` over
sorted ids, after every hosting key, `Member` row and queue row the merge takes. It
is the merge's last hosting write, not its last statement: `member-merge.ts` deletes
the loser after it, while holding the bumped trip rows. That bump is not under the
trip key, and needs not be: it commits with the standing change, so an evaluation
that read the old revision is left behind by it, and one that reads the new
revision reads the merged standing too. Merges serialise on the hosting policy-set
key, so two merges never update overlapping trip rows concurrently.

**A bound member ceiling moves every trip the member attends.** The standing
fan-out (`enqueueHostingCoverageReevaluationForMember`) and the merge plan read the
person's current and future bookings capped at `HOSTING_COVERAGE_MEMBER_FANOUT_LIMIT`
(50). When the raw read fills it, the bookings past it are never re-checked, so
`invalidateMemberGroupTripCover` increments the revision of every trip the person
attends (organiser, join, or the parent of a split child they attend) in ONE
set-based `updateMany`, with no id list because those rows were never read. In the
standing fan-out it is the last write on every path that returns; in the merge it
replaces the id-list bump above, which it covers. Neither takes a new key.

**Row-lock cycles end in a rollback, never a hang.** The trigger and both
revision bumps take `GroupBooking` row locks as their last hosting lock. The other `GroupBooking` row
writers — the join-status writer in `group-booking.ts`, the cancellation fence and
`markGroupCancelled` in `group-cancel.ts` — update the row and then wait on nothing
else before commit, so whoever holds a trip row is never waiting on a key the other
side holds. (Not every writer that reaches a truncating fan-out holds `lock(1)` —
the membership-standing seam's callers need not — so the argument rests on that
ordering, not on `lock(1)`.) One writer does wait while holding a trip row: the
merge's `applyMoves` re-points `GroupBooking.organiserMemberId` before the merge
takes its `Member … FOR UPDATE` set. A truncating fan-out that holds one of those
rows `FOR KEY SHARE` while its trigger waits for that trip row would close a cycle;
the merge's bounded `Member` wait (#4855, `55P03` → its safe 409) or PostgreSQL's
deadlock detector breaks it by rolling one whole transaction back, so the cost is
a manual or next-run retry, never a hang or a half-written bump. Nothing retries
in-process: the merge route maps only `MemberMergeError`, so a deadlocked merge
shows a generic error with nothing saved and the admin runs it again. Two more
cycles resolve the same way.
The merge's loser delete runs while it holds the bumped trip rows, so a truncating
fan-out whose trigger waits for one of them while holding a row that delete needs
closes a merge/trigger cycle. And a set-based bump locks rows in scan order, not id
order, so it can cross a fan-out's trigger (or another bump) that took a second trip
row first. Both are broken by the deadlock detector (`40P01`) rolling one side back,
bump and fan-out together; nothing half-written survives. A future `GroupBooking` writer that waits
on a hosting key or a `Member` row while holding a trip row must reconcile this
first.

The kiosk's own reads (revision, the policy re-queue cohort and each card's
dependent count) are plain reads with no lock: a wrong answer can only withhold.

#### Which client reads the subscription-lockout mode (#2543)

The same rule, reached differently. `peekSubscriptionLockoutMode()` takes no `db`
and reads two uncached settings rows (`loadEffectiveModuleFlags` and
`loadMembershipLockoutSettings`) through the module client, so it cannot be handed
a `tx` — which means an in-transaction caller must not call it at all. Instead the
mode is **resolved once per request, outside the transaction, and passed down as a
value**:

- `resolveGuestRateMembershipTypes` and
  `priceBookingGuestsWithMembershipTypePolicy` take
  `subscriptionLockoutMode`, and it is threaded from every booking write path
  through `createDraftBooking` / `createConfirmedBooking` /
  `createWaitlistedBooking` (shared `BaseInput`), `prepareGuestPlan`,
  `calculateModifiedPricing`, `removeBookingGuestInTransaction`, the guest-add
  route, `modify-quote`, the quote route and the waitlist sweep.
- The pricing gate is reached from inside `booking-create.ts`,
  `booking-modify-plan.ts`, `booking-date-modification-service.ts`,
  `booking-guest-removal-service.ts`, `waitlist.ts`, `waitlist-cross-lodge.ts`,
  `booking-request-shared.ts`, `group-booking.ts` and the guest-add route — every
  one of them holding a per-lodge capacity lock and often `lock(1)` as well. An
  independent settings read there is exactly the second-pool-connection shape the
  hosting rule above forbids, and it applied to EVERY club in EVERY mode, because
  the read happens before the mode is known.
- `peekSubscriptionLockoutMode()` remains the fallback for a caller that genuinely
  holds no mode. It exists at all (rather than `resolveSubscriptionLockoutMode`)
  because the latter refreshes the financial-year cache, which can reach Xero —
  a provider call the booking rules forbid outright inside a transaction.

The mode is also passed for a second, non-pool reason: two independent reads in
one request can disagree if an admin saves the panel between them, which on
`modify-quote` (at #2543, seven or more pricing passes, two differenced into the
member's settlement delta) is a money error rather than a nuisance. See the
`INV-LOCKOUT` rules in `docs/invariants/subscription-lockout-pricing.md`.

#### Which client reads the Xero lock dates (#3232)

Not a database client at all, which is why it is the sharpest case of this rule.
The ordinary date-edit guard (`assertProposedDateEditClearsXeroLockDate`, #1729)
consults the club's persisted timezone, its module flags, its Xero connection
and — on a cold or expired cache — `getXeroLockDates()`, a live HTTPS request to
Xero with a possible OAuth refresh. It has always been documented as a call that
must sit outside any transaction, and it did: `modifyBookingBatch` calls it in
its preamble, above `withOptionalTransaction`.

**Above `withOptionalTransaction` is not outside the transaction for a caller
that supplies one.** That helper runs its callback on the caller's `tx`, so on
the caller-transaction path the global money key and the per-lodge capacity key
are already held when control enters the service — and the preamble's three
reads, the provider request among them, ran under both. #2525's approve-and-
execute path had that exposure from the start; #3232's linked move made it a live
member API on both date doors, twice per transaction, and this file's own rules
forbid a provider call there outright.

The remedy is the same "resolve first, pass a value" shape as the two sections
below, with one addition the linked move forces. It composes TWO booking writes
and discovers the second **under its locks**, so "call the guard for each booking
beforehand" is not available to it. The guard is therefore split: the club and
provider facts (`resolveXeroLockDateFacts`) resolve outside any transaction into
ONE value that covers every booking, and the per-booking decision
(`assertDateEditClearsXeroLockDateFromFacts`) is synchronous arithmetic over the
booking row, which a caller may safely run under its locks — and does, against
the post-lock row rather than a pre-read one. A caller that can enumerate its
check-ins passes them and usually pays nothing, because only a retroactive
check-in is guarded at all; a caller that cannot resolves the facts over EVERY
booking instead.

**And a caller-transaction caller has no choice about that, by construction.**
Given an enumerated candidate set the resolver short-circuits to
`not-applicable` when none of them is retroactive, and the decision then returns
without looking at the booking at all — so enumerating on a path that discovers a
booking under its locks would hand the guard a set that does not contain the
booking it is about to judge, and a retroactive invoice would be re-dated into a
closed accounting period with no refusal at all. The only function that can build
the caller-transaction value, `prepareBatchModificationForCallerTransaction`,
takes no candidate set, and its result is branded so nothing else can construct
one. The audience the refusals are worded for rides on the facts for a related
reason: the captured read-failure error is worded at resolve time and cannot be
re-worded later, so a decision taking its own audience would honour it for the
locked-period refusal and ignore it for the other — disclosing the club's Xero
connection state to a member.

Alongside it, `modifyBookingBatch` now **refuses a caller-supplied transaction
without a `preTransaction` value** carrying those facts, the member-guest add
policy and the subscription-lockout mode. That refusal is the enforcement: there
is no position inside a transaction-aware function that is outside the
transaction on every path, so the only safe rule is that the answers arrive from
whoever owns the commit. `lock-bound-club-zone-outside-transaction.test.ts` bans
the resolvers themselves from every such module except its one named
pre-transaction function — the frame that census was previously stopping one
short of, which is how three indirect readers sat in a preamble under two locks
with a green suite. Its list of banned resolvers includes the guard's own
module-client booking read (`readXeroLockGuardDateEditBooking`), which was missing
from it: a second pooled connection taken under both keys is the same hazard as
the settings reads beside it, and the only thing stopping it being called from
inside a transaction was that nobody had.

#### Which client reads the club's timezone (#2870)

The same rule again, and the one place it decides whether a member keeps a bed.
A payment link expires at the end of the check-in day in the club's **persisted**
timezone (`INV-CONFIG-002`), and four decisions read that one boundary: the mint
in `payment-link-reissue.ts` / `payment-link-split-guest.ts` /
`payment-link-review-approved.ts` / `booking-request.ts` / `group-booking.ts`,
the refusal to mint a link that would be born expired, and the two
capacity-releasing `PENDING -> CANCELLED` terminal cancels in
`cron-confirm-pending.ts`. Four of those sites are inside a
`prisma.$transaction` already holding `acquireLodgeCapacityLock`, one of them
under `lock(1)` as well.

Resolving the zone is a `clubTimeSettings.findUnique`. So the zone is **resolved
once, outside the transaction, and passed as a value** to
`paymentLinkExpiryForCheckIn(checkIn, zone)`, which is pure and takes no client —
`mintSplitGuestPaymentLinkIfAbsent` and `resolveHoldWindowUnderLock` both take
the zone as a parameter rather than reading it. The reader is
`readClubTimeZoneOutsideRequest()` from `club-time-zone-runtime`, not
`clubTime()`, because those files are reachable from
`src/instrumentation.node.ts`; `docs/CLUB_TIME_KERNEL.md` -> "Where the zone
comes from" is the rule and the measurement.

`confirmPendingBookings` reads it **once per run** rather than once per booking,
for the second, non-pool reason as well: two bookings resolved in one tick must
be judged against the same club day, or a zone change mid-run would cancel one
booking's hold and extend another's on different boundaries.

**What enforces it, and why it is a source contract.** `paymentLinkExpiryForCheckIn`
imports no reader at all, so it cannot resolve the zone under a lock however it is
called — the refuse-when-handed-a-transaction-client shape used by
`buildSubscriptionBillingPreview` has nothing to key on here, because there is no
client to key on. What is left to protect is a property of the **callers**:
each one's own `await` must sit outside its own transaction. Two guards hold it.

- `payment-link-expiry-club-zone.test.ts` -> `reads the club's zone outside every
  transaction, in every writer` reads the owner files off disk, paren-matches
  every `$transaction(...)` argument list, and fails on a
  `readClubTimeZoneOutsideRequest(` found inside one. It covers every writer
  at once, including `approveBookingRequest` and `verifyAndCreateNonMemberJoin`,
  which no runtime test reaches — measured: a read added straight after
  `acquireLodgeCapacityLock` in both of those files left every suite covering them
  green. A companion case fails if the scanner stops matching anything, so it
  cannot go quietly vacuous.
- `cron-confirm-pending.test.ts` counts the zone reads that happen **while a
  `$transaction` callback is running**, and requires zero. A per-run call count
  cannot stand in for that: a read that moved inside the transaction but still ran
  once per run keeps the count at 1 and passes.

If you add a writer on this boundary, the first guard already covers it the
moment its file joins that census's list; add the file, do not add a bespoke test.

#### Which client reads the cancellation and non-member-hold policy (#3110)

`getNonMemberHoldPolicy`, `getNonMemberHoldDays` and `loadCancellationPolicy`
(`cancellation.ts`) each take an optional trailing `db` that defaults to the
module-level Prisma client, under the same one-line rule the three sections
above state: **a caller already inside `prisma.$transaction` MUST pass its own `tx`.**
The three share a private helper, `getBookingPeriodForDate`, which holds two of
the reads, so the parameter is threaded through it as well.

**Nine call sites are in that position**, every one of them holding
`pg_advisory_xact_lock(1)` **and** the per-lodge capacity lock. Six pass `tx`
directly: the guest-add route, `modifyBookingDates` (two reads),
`adminShiftBookingDates`, `booking-cancel.ts`'s paid-cancel path, and the
waitlist confirm. Three are reached indirectly, through helpers that hold no
transaction opener of their own:

- `applyLifecycleTransitions` already takes `tx` as its first parameter and
  passes it on;
- `calculateModificationSettlementOptions` and `calculateModificationChangeFee`
  take a **required** `db`. Required rather than defaulted, and deliberately:
  neither `booking-modify-settlement.ts` nor `booking-modify-plan.ts` imports a
  module-level Prisma client at all, so a `db = prisma` default would place a
  silent fall-back to a second pooled connection inside a transaction-scoped
  helper — the exact failure the parameter removes, in the hardest place to see
  it. It also turns the caller census into a typecheck rather than a grep.

Hoisting these reads above their transactions was considered and rejected at
every site. All nine feed the readers a `checkIn` and `lodgeId` taken from a
booking row re-read by `tx.booking.findUnique` **after** both locks, and two of
them read against `newCheckIn` — a value the transaction is itself computing. A
hoisted read would resolve the policy against a check-in the transaction is in
the middle of changing, which reintroduces the snapshot divergence passing `tx`
exists to remove.

**Eleven other call sites are deliberately outside a transaction and keep the
default:** the quote route, booking create, the exception-approval path, the
booking-request approval, the group-join and cross-lodge waitlist offers, the
pending-confirm cron, the advisory `modify-quote` route (which now passes the
module client explicitly, because its helper requires the choice), the
cancel-preview route, the booking detail page and `group-cancel.ts`. Those are
pre-write or read-only checks with no lock held, so the module client is correct
and cheapest there.

This is a **pool** argument, not a lock-order one: no cancellation-policy or
booking-period writer takes a per-lodge capacity lock, and no booking path takes
a policy-set key, so the two keyspaces are disjoint and cannot deadlock in
either order.

`cancellation-policy-client-contract.test.ts` pins both halves off the real
source, with **no allowlist of sites**, so a tenth in-transaction call site is
caught the day it is written rather than by the next audit. It reads the
transaction spans lexically — including `withOptionalTransaction`, which a scan
built only from `prisma.$transaction(` misses — and separately requires any
reader call inside a function that *receives* a client to pass that client on,
which is the only way to reach the three indirect sites.

### Composition: application-approval mapping (E10, #1936)

The membership-application approval transaction is the one writer that composes
the application and member-lifecycle families. Its fixed acquisition order is:

1. `member-application:<applicationId>` (the existing approval lock), THEN
2. every mapped target's `member-lifecycle:<memberId>`, in **sorted key order**.

Counterpart analysis — no cycles are possible:

- Other `member-lifecycle` holders either take one key or use sorted multi-key
  acquisition. Member archive/delete approval (`member-lifecycle-actions.ts`)
  and unarchive (`member-unarchive.ts`, #5540) lock exactly one member and take
  no application lock; the admin family-group request
  review transactions (`admin-family-group-requests-service.ts`) lock exactly
  the one pre-existing member being linked into (or removed from) a group
  before writing `FamilyGroupMember` — required because a `FamilyGroupMember`
  insert does not bump `Member.updatedAt`, so only the lock (not the mapping
  preview token) can serialise it against the mapping approval's
  in-any-family-group collision guard. (The group-create *reject* transaction
  takes no member lock: it links nobody into a group.) Member merge locks master
  plus loser, and the hosting drain locks the claimed owner plus non-null actor;
  both sort and de-duplicate before acquiring the first key.
- No `member-lifecycle` holder ever acquires a `member-application` lock, so
  the application → member-lifecycle direction is one-way.
- Adding a member who may already be in the group takes no key of its own
  (ALP-1253). The invitation accept, partner-invite claim, dependents link and
  request review all go through `ensureFamilyGroupMember`
  (`family-group-membership.ts`): the `FamilyGroup` row `FOR SHARE`, then one
  `INSERT ... ON CONFLICT DO NOTHING`. The group edit, the group delete and an
  approved removal start with `lockFamilyGroup`, the same row
  `FOR NO KEY UPDATE`. So a join and any of those three take turns on one group,
  and two joins do not wait for each other. The insert also waits for a removal
  by a writer that does not take the group row, and then adds the member.
  - Before accepting either invitation or approving a request that adds an
    existing member (including group creation), call `lockFamilyJoiner` after
    the membership insert and before spending the token or approving the
    request. It locks the joiner's `Member` row `FOR SHARE`, then reads it
    (ALP-1279). A removal may not know about this group yet. The insert's
    foreign key alone does not exclude a change to `active`, and a plain read
    can still see the old value. Recheck that door's eligibility on the locked
    row and throw to roll back the join on refusal. A dependant link
    deliberately permits an inactive target.
  - Another member those later inserts name (who sent the partner invitation,
    or the partner a new family invites) goes to `lockFamilyJoiner` too, which
    takes that row `FOR KEY SHARE` before the joiner's. Deleting that member's
    account holds their row and then clears the email link on the joiner's, so
    the other order is a deadlock.
  - The group row comes before the caller's `Member` row and before the claimed
    invite token, because the edit goes on to the first and the delete to both.
  - The strength is `NO KEY UPDATE` because a transaction that writes one
    `Member` row twice re-checks its `billingFamilyGroupId` foreign key against
    the group row. An edit of a member's record does, when it also moves whose
    email they get. Behind a full `UPDATE` lock it would wait for a delete that
    is waiting for that `Member` row.
  - A save that changes a dependant's parents or their email contact writes
    plain columns, never Prisma's `connect` or `disconnect` (ALP-1267). Prisma
    sends each `disconnect` as its own `UPDATE`, which made the row be written
    twice, and the second write needs the group's row and the parents'. That
    deadlocked an unlink, a link and an approved child request, the last two
    when they gave the child their own email, with a group edit or delete, an
    approved removal, the parent's archive, cancellation or account deletion,
    and the dependant's archive.
  - An unlink can leave the dependant with their other parent. It takes that
    parent's `Member` row with `lockNamedMember`, `FOR KEY SHARE`, then the
    dependant's `FOR NO KEY UPDATE`, then reads the dependant and writes them:
    the named parent before the dependant, as an account deletion takes them.
    If that parent is leaving the club, the unlink waits from the moment their
    removal holds their row in full, its hosting `Member FOR UPDATE NOWAIT`,
    and then sees what it saved. Before that moment the unlink holds the row,
    so the removal can be refused there, and that officer tries again.
  - Two officers can unlink a dependant from both parents at once. The second
    waits at the dependant's row, so it does not put back the parent the first
    took off. An unlink that waited there and then finds a remaining parent it
    does not hold answers 409 and writes nothing.
  - The delete removes the memberships and clears `billingFamilyGroupId` before
    it deletes the group. The group's own cascade would reach the join requests
    first, and a request approval and a member merge write those last.
  - A dependant link works out whose email the dependant gets before it writes
    them, and saves that in the same one `UPDATE` (ALP-1306), with
    `writeMemberWithSettledEmail` (`member-email-inheritance-write.ts`). It used
    to settle the email in a second write, which could deadlock with the writers
    above whenever the link moved the dependant's email. It holds rows in the
    unlink's order: whoever the write would newly name as the email contact
    (`lockNamedMember`), then the dependant `FOR NO KEY UPDATE`, then it reads
    the dependant again and decides on that read. It does not hold a contact it
    does not newly name, such as a first parent with no address: that would turn
    away the deletion of their account for nothing. While it holds one it does
    name, their removal can be refused, as for an unlink.
  - Still open (ALP-1315), where PostgreSQL can end one side: an edit of a
    member's record that moves whose email they get still writes their row twice.
    By reading only, a family's login-holder transfer can too, for a member of
    the family who has a parent.
  - Also open (ALP-1308), by reading only: an approved child request for a dependant
    already linked to the requester takes the pair's
    `MemberParentPartnerExclusion` row and then the dependant's `Member` row. An
    unlink, archive or cancellation that clears that link takes them the other
    way round, the pair row by trigger.
  - Removing the membership a group is billed to makes the foreign key write the
    group row in full. An approved cancellation, a bulk deactivation, an
    approved account deletion and an approved archive take members out of every
    group, so they go through `leaveEveryFamilyGroup`: it takes each such group
    row `FOR UPDATE` in id order, then clears the pointers, then deletes the
    memberships. A dependants link that joins several groups joins them in the
    same id order.
  - The first three of those write `Member` rows long before that, and a join,
    an edit, a delete or an approved removal holds the group row and then needs
    a `Member` row. So before their first `Member` write they take the row of
    every group the member is in with `lockFamilyGroupsOf`, `FOR NO KEY UPDATE`
    in the same order. `leaveEveryFamilyGroup` stays where it is: its full lock,
    taken that early, would make a save that writes one `Member` row twice, as
    that edit of a member's record does, wait on its `billingFamilyGroupId`
    check while the cancellation waits for that row.
  - Every group, not only those billed to them, because the fee screen can bill
    one to them later. It takes `lockFamilyGroup` before it reads the
    membership, so it waits for the removal and then answers that the member
    cannot be billed. An archive needs no early lock: it takes the group first,
    and the fee screen bills only an active member.
  - A member merge calls `lockFamilyGroupsOf` for the duplicate, at the start
    of each attempt. It clears the survivor's own links to the duplicate, a
    `Member` write, before it moves a billing pointer to the survivor's
    membership, and it shares no key with an approved cancellation, a group edit
    or a group delete. Without it, when the survivor gets their email from the
    duplicate, it deadlocks with a cancellation of the duplicate the group is
    billed to, and with an edit or delete of a group the survivor chose for
    their own billing.
  - That also closes the first case of ALP-1280, proved in both orders: a claim
    of an invitation the leaving member sent, against their bulk deactivation or
    account deletion.
  - Still open (ALP-1307): an archive or cancellation clears its member from
    `parentMemberId` and then from `secondaryParentId`. An unlink that moves
    them from the second to the first in between leaves the dependant linked to
    a member who has left.
  - Also there (ALP-1305), by reading only: a group the member joins after the
    early lock, and that is then billed to them before the removal saves, is not
    covered. `lockFamilyJoiner` leaves only the time until the removal holds the
    member's own row.
  - A second delete of one group, or a name-only edit of a group already
    deleted, finds no row and answers 404 with nothing written.
  - A caller may hold `member-lifecycle` keys while it waits, because every
    remover that takes one takes it before its delete. A partner claim takes
    both partner keys before its first row, whether or not it forms a partner
    link, since a dependant link or a member merge holds them while it reaches
    for the rows a claim writes.
  - An approved cancellation takes no such key: landing between a caller's
    insert and its commit, its hosting `Member FOR UPDATE NOWAIT` can be
    refused, and the officer tries again. A bulk deactivation and an account
    deletion can be refused the same way by an invitation accept or a partner
    claim, which take no member-lifecycle key. So can those of a partner a
    group creation request invites: its approval takes only the requester's key.
  - `family-membership-removal-races.realdb.test.ts` proves the orders.
- Within the member-lifecycle family the approval acquires multiple keys in
  sorted order, matching the same-family rule above.

The F20 clamp inserts any required Xero deallocation outbox row before releasing
the member-credit lock. Provider GET/delete/recreate calls run later, outside the
transaction; ambiguous provider state fails to durable retry/manual review.
Allocation and deallocation handlers detect another RUNNING operation for the
same Payment. Separate runners can claim both rows before either check, so this
contention uses a dedicated transient result: each loser returns to PENDING
(never FAILED), and a later scan runs them without overlap. A post-recreate
verification (or next-run top-of-loop guard) mismatch that is explained purely by
Xero eventual consistency relative to the durable checkpoints — a just-deleted
allocation still listed, or a just-created recreate not yet listed — reuses that
same transient PENDING requeue (bounded, so persistent non-convergence still
lands FAILED) instead of failing terminal; only a mismatch no eventual-consistency
projection explains stays terminal. Provider-verified
local slice/link reconciliation retakes the member ledger lock.
The deallocation worker's first member-locked transaction records one durable
snapshot of desired applied cents plus all precise slices. Clamp, inbound repair,
and allocation planning query the deallocation fence under that same lock.
A fresh PENDING row fences inbound/clamp writers so stale provider truth cannot
undo the committed local target. Allocation/deallocation workers may pass it to
preserve queue order only while it has no snapshot/checkpoint; a manually
requeued checkpointed PENDING row remains fenced, as do RUNNING and any
provider-ambiguous failure states. Manual retry only CAS-requeues to PENDING;
the outbox claim is the sole authority that may execute provider calls.

The `create-payment-intent` pay transaction (#2265) does all three tiers of
work — it flips a booking's status, it claims capacity, and it moves credit —
so it takes all three locks, in the house order: the global booking lock(1)
first, then the booking's per-lodge capacity lock, then (inside
`consumeStoredCreditElection`) the per-member credit-ledger lock. lock(1) is
what makes it mutually exclusive with cancel, capture and the settlement paths;
without it the status writes could resurrect a just-cancelled booking. Every
status, capacity and money decision consumes a post-lock re-read, never the
pre-transaction snapshot.

Both arms of that transaction take both booking-tier locks. The DRAFT arm
capacity-checks (DRAFT-scoped exemption: a DRAFT can never carry a persisted
override) and claims `DRAFT -> PAYMENT_PENDING` with a status-guarded
`updateMany`. The already-`PAYMENT_PENDING` arm — an admin-released
`AWAITING_REVIEW` booking — re-checks capacity too and honours a persisted
override (#1771), which that arm CAN carry: it may settle the booking at $0
below, and a settle without a capacity claim is exactly what the other settle
paths refuse to do. On a capacity refusal it 409s; nothing was charged, so
nothing is cancelled or refunded.

The election itself is taken with a guarded claim: `updateMany` matching the
booking id, `PAYMENT_PENDING`, and the exact amount that was read under the
ledger lock, in the same transaction as the ledger write. Two racing consumers
therefore cannot both apply the credit — the loser matches zero rows and
returns "nothing to do" rather than a phantom outcome its caller would act on
(a second confirmation email, a second Xero invoice, a second `MEMBER_PAID`
event). The $0 settlement's `PAID` write is status-guarded the same way and
throws on count 0, rolling the credit application back with it.

The Internet Banking switch consumes the election under the same three locks it
already held, after its capacity decision, so a refused switch leaves the
election intact. Every provider call (the Stripe intent, the confirmation
email, the Xero invoice queue, the superseded-intent drain) stays outside the
transaction.

The settlements CLEAR the election with the same guarded-claim discipline
(#2319). `clearStaleCreditElection` moves the column from the exact amount read
to NULL and reports whether the claim landed, so a settle running alongside a
consumer never clobbers it: either the consumer already applied the credit (the
claim matches nothing and the settle reports "nothing stale", which matters
because a phantom clear would tell the member their credit went unapplied when it
had just been applied) or the consumer has yet to run and is untouched. The three
clearing writers all hold lock(1), which both consumers also take, so the guard
is belt and braces rather than the primary defence — but the property no longer
depends on that lock still being there. The writers are
`markBookingPaymentSucceeded`'s `PAID` claim, the Internet Banking inbound
reconcile's `PAID` and late-capacity-failure `CANCELLED` flips, and the
repriced-to-$0 auto-pay in both modification services. Each clear's reporting —
the audit row and the operator alert — runs POST-commit, outside the transaction,
because it sends email; the public payment link's refusal for an election-bearing
booking is signalled out of its transaction by a private error for exactly the
same reason.

Never-captured cancellation and Internet-Banking hold expiry acquire global
booking lock(1) first and the per-member credit-ledger lock second. While
holding both, they query for any non-complete applied-credit deallocation
before their first write. If one exists they defer the whole transition; a
later retry computes the clearing amount from provider-converged slices. The
inbound reconcile's late capacity cancel (#3792) does the same: the reconcile
takes its lodge key and then the member key at the top of its transaction
(global → lodge → member), before its first `Payment` write, and the cancel
throws the busy error, so the inbound event retries after its backoff, and
restores the applied credit under the member lock. Hold
expiry also re-reads the booking's invoice-payment links recorded since its
live Xero read, under both locks before its first write, and keeps the hold if
one exists (`INV-PAY-107`, #3643). The inbound link write takes no booking
lock, so this narrows the race rather than serialising it; the clearing-note
builder's shortfall refusal is the backstop. The live read runs before the
transaction, never inside it. The paid cancel path's claim may now also record
a part payment Xero showed (read before the claim) as the payment's captured
row and queue the unpaid rest's clearing-note outbox row, under the same
lock(1) and lodge lock it already holds; it first re-checks, the same narrowing
way, for payment links recorded since its read, and throws to roll back on any
change. No lock is added. The
paid/captured cancel (refund) path does not take the credit-ledger lock or this
fence: it restores credit from the payment mirror (mirror-based and capped) and
never sizes clearing from slices. Legacy inbound rows missing
those slices are repaired under the member-credit lock only when a unique
positive funding lot proves provenance. Slice reduction/deletion is therefore
working state, while the operation checkpoint/history and inactive/active
object-link history preserve the durable audit trail.

### Composition: diagnostics budget reserve (AID-2, #2371)

`reserveDiagnosticsBudget` (`ai-diagnostics-usage.ts`) is the AI Diagnostics
spend gate, and it deliberately does NOT reuse the page-help AI assistant's soft
read-then-spend cap (`checkAiBudget`, which is documented there as able to
overshoot by cents under concurrency). A diagnostics session is a MULTI-TOOL
agentic loop making several paid provider roundtrips, so a burst of concurrent
sessions could overspend a soft cap. Instead each paid roundtrip takes a
**guarded claim**: inside one short transaction it acquires
`pg_advisory_xact_lock(hashtext('diagnostics-budget-reserve'), hashtext(<month>))`
as its first statement, reclaims expired reservations for that month, sums the
live reservations (`DiagnosticsBudgetReservation`) plus the settled spend
(`DiagnosticsUsageMonthly.settledCents`), and inserts a worst-case reservation
ONLY if `settled + reserved + reserveCents <= budget`. The advisory lock
serialises every reserve for the month, so each admitted reservation sees the
committed reservations of all prior ones and the invariant holds for every one —
`settled + reserved` can never exceed the budget at a fixed rate. Since #3354 the
same locked transaction also reads `AiSpendCurrencySettings` through `tx`, in the
same snapshot as the budget, and sizes the reservation at that rate; an
administrator changing the rate between one roundtrip's reserve and its settle
can therefore overshoot by that one roundtrip scaled by the change (budget
10000, settled 9000, a 900 reservation at 0.90, the rate raised to 5.00
mid-call, a 400 NZD-cent settle books 2000 → 11000), and by nothing more. A lost
claim (over budget) inserts nothing and denies the paid call (no side effect),
exactly like the status-guarded `updateMany` claims elsewhere in this document.

The provider call runs entirely OUTSIDE this transaction (the lock releases on
commit). Afterwards `settleDiagnosticsRoundtrip` deletes the reservation and
books the actual cost into `settledCents` in a second short transaction that
takes the **same** per-month advisory lock as its first statement. This is
load-bearing: without it a settle's reservation-delete + `settledCents` increment
could commit BETWEEN a concurrent reserve's two READ COMMITTED reads (settled
spend vs. live reservations), so the just-settled roundtrip would be counted in
NEITHER term — its reservation already gone, its settled increment not yet in the
reserve's snapshot — under-counting committed spend and admitting an over-budget
reservation. Sharing the lock makes reserve and settle mutually exclusive per
month, so every reserve sees a consistent `settled + reserved` sum. Settle takes
only this one key (never a second lock), so it cannot form a lock-ordering cycle
with the reserve or anything else. The reservation's `expiresAt` is a
crash-safety backstop so a process that dies between reserve and settle cannot
pin worst-case budget for the rest of the month — the next reserve for that month
sweeps it. The multi-tool loop is bounded
by `DIAGNOSTICS_MAX_TOOL_ROUNDS`, so one session's worst-case is
rounds x worst-case-roundtrip and the monthly budget bounds the sum across
sessions. This is a single-domain lock keyed per month; it composes with no
other lock family (no booking, capacity, credit, or policy writer takes it, and
it takes none of theirs), so it cannot form a cycle. FAIL-CLOSED throughout: a
missing delegate, a lock/read/insert fault, or an unwritable meter denies the
paid call.

The mutual exclusion this rests on is proven against a real PostgreSQL by
`ai-diagnostics-budget-race.realdb.test.ts` (#2532), which runs from the same
opt-in harness as the rest of this document's race proofs. Its lead test FORCES
the overspend interleaving rather than racing for it: a third connection holds
the per-month key open, and both reservers are then observed queued on that
exact key in `pg_locks` while `pg_stat_activity` still shows them with no
transaction id — i.e. blocked before either wrote anything — before the holder
is released. So removing the lock, taking it after the budget reads, or taking
it after the guarded insert each fail deterministically instead of flaking. See
`docs/ai-diagnostics/README.md` ("Concurrency proof").

The first four are the **booking / capacity / credit cluster** — they interact,
and are where the ordering discipline matters. The remaining rows are
independent single-domain locks. Their namespaced keys do not intentionally
contend with the cluster or each other. The legacy Xero member-contact key is an
explicit exception: retain it only for its two current counterpart writers and
do not use unnamespaced `hashtext(<id>)` for new lock families.

### Narrow row- and table-lock protocols

#### Lock raw, read typed (#2289)

**Lock raw, read typed (#2289).** Every **raw** row lock below takes its lock
with `$executeRaw` on a statement that selects a **constant** (`SELECT 1 … FOR
UPDATE`), and then reads whatever it needs through the ordinary Prisma model,
inside the same transaction and therefore under that same lock. (Not every row
lock in this document is raw — the member-photo cleanup writers acquire the
`Member` row lock through an ordinary `member.update`, as that protocol
describes. The rule below is about raw statements.) The lock is held for the rest
of the transaction, so the two statements are behaviour-identical to one
`SELECT the-columns … FOR UPDATE`, at the cost of one extra round trip in a
transaction that already makes several.

**With one exception that every raw lock on a MUTABLE key must handle.** The
equivalence holds only while the lock statement matches at least one row.
`FOR UPDATE` locks nothing when it matches nothing, and this repository runs at
READ COMMITTED deliberately (see `src/lib/member-merge.ts`), so the follow-up
model read takes a **fresh statement snapshot** and can return a row that was
inserted — or renamed onto that key — after the lock ran, with no lock held on
it. A single `SELECT * … FOR UPDATE` could not do that: an unlocked row could
never be in its result set. `$executeRaw` returns the affected-row count, so the
zero-match case is detectable for free; treat it as **not found**, which is
exactly what the single-statement form produced for that interleaving. This bites
only where the lock key can change under you. Booking creation used to lock on
`PromoCode.code` and check the count for this reason; since #3827 it resolves
the code to its immutable id first and refuses a row whose code changed in
between, so every site below keys on an immutable cuid (or materialises its
singleton before locking) and cannot see a row appear between the two
statements, except the message-board mirror's post lock (#4586), which keys on
the mutable `ClubPost.serverPostId` and reads a zero count as not found, and the
login-throttle claim (#4609), whose row a clear can delete between its ensure and
its lock, which reads a zero count as lost and ensures and locks once more.

The reason is not tidiness. `$queryRaw<SomeRow[]>` is an **unchecked cast**: raw
SQL returns the *physical* column names and the generic declares whatever the
author believed, so where the two disagree every property arrives `undefined` —
and `undefined` is quietly falsy in exactly the comparisons that guard money.
Booking creation used to read its locked promo that way, and in a deployment
whose columns differed it silently disabled the total-redemption cap
(`undefined !== null` is true, `n > undefined` is false) and zeroed the
FREE_NIGHTS discount (`?? 0`), so members were quoted a discount and charged
without it, for months, with nothing logged. Prisma owns the mapping, so a model
read cannot drift that way.

A statement that genuinely cannot be a model read — the rate limiter's atomic
`CASE … RETURNING` upsert is the only one in production code — validates its rows
with `decodeRawRows` from `src/lib/raw-sql-rows.ts` instead. Both halves are
enforced across non-test code in `src/`, `scripts/` and `prisma/`: ESLint rules
refuse a `$queryRaw<…>` generic or a `SELECT *` in a raw statement, written
either as a tagged template or as a `Prisma.sql` composition passed to the call;
and `src/lib/__tests__/raw-sql-shape-guard.test.ts` pins the whole raw-SQL
call-site inventory so a new one has to be classified. Tests are deliberately
exempt from both — `concurrency-lock-races.realdb.test.ts` reads raw counts on
purpose, and a test's wrong shape fails the test on the spot rather than
mispricing a booking.

#### Held-party guest rows before a dietary rebuild (#3029)

- **Held-party guest rows before a dietary rebuild** —
  `src/lib/booking-guest-row-lock.ts` (`lockBookingGuestRowsForUpdate`, #3029
  C3): when a booking-request approval deletes and recreates a held party
  because its head-count changed, `planHeldPartyRebuildDietary` first takes
  `SELECT 1 FROM "BookingGuest" WHERE "bookingId" = … ORDER BY "id" FOR UPDATE`,
  then reads each row's dietary/allergy value through the model and carries it
  by identity. Counterpart writer: the admin guest-dietary edit
  (`PATCH /api/admin/bookings/[id]/guest-dietary`), a single-row occupant-matched
  `updateMany` that holds no advisory key. An edit that committed first is read;
  one that arrives later waits on the row lock and, once the rebuild commits,
  matches no row and is refused — never lost while audited as a success. Order:
  the approval already holds `pg_advisory_xact_lock(1)` and the lodge capacity
  key, so global -> lodge -> BookingGuest rows; rows are taken in id order.
  The in-place rewrite (same head-count) takes the same lock before it reads
  the stored values it keeps or replaces (#3029 F1). `bookingId` never changes
  on a guest row, and every writer that INSERTS a guest into a party takes the
  global key first, so no row can appear unlocked between the lock and the
  read. Member merge takes no global key; it never inserts a guest — it
  re-points existing rows' `memberId` — and it serialises with the approval on
  the lodge capacity key.

#### Booking-ledger back-post (#3583)

- **Booking-ledger back-post** — `src/lib/booking-ledger-back-post.ts`
  (`lockBookingForBackPost`, #3583): the operator back-post posts a historical
  booking's ledger lines on a live database, one booking per transaction. It
  takes `pg_advisory_xact_lock(1)` (the key every settle, cancel, edit and
  closure posts under), then `SET LOCAL lock_timeout = '5s'` so no later wait
  holds the global key for long (a booking that times out is rolled back and
  listed `LOCK_TIMEOUT` for a re-run), the booking's lodge key, then reads the
  owner (after the lodge key, the settle's order since #3792; a merge tries
  the owner's credit key before it moves a booking) — the member credit-ledger key of every
  member its credit rows name (sorted, `lockMemberCreditLedgers`), then `SELECT 1 FROM "Payment" …
  FOR NO KEY UPDATE` and `SELECT 1 FROM "Booking" … FOR NO KEY UPDATE`, and
  re-reads everything under them. Payment before booking is the order of the
  one settlement writer that reaches the ledger without lock(1), the card-refund
  writer (`lockPaymentForRefundedTotal`); `NO KEY UPDATE`, not `UPDATE`, so the
  foreign-key share lock a concurrent writer's ledger line takes on the booking
  is never refused. Taken booking-first with `FOR UPDATE`, the back-post and a
  live card refund deadlocked on real PostgreSQL; either change alone cleared
  it in the race suite, and both are kept.
  Both statements may match nothing (no payment), which reads as nothing to
  lock. Raced against a live date shift and a live card refund in
  `booking-ledger-back-post.realdb.test.ts`.

#### Kept late-capture task row (#3635)

- **Kept late-capture task row** — `src/lib/xero-kept-late-capture-invoice.ts`
  (`lockKeptLateCaptureTask`, #3635): `SELECT 1 FROM "ManualRefundTask" WHERE
  "id" = … FOR UPDATE` on the #3639 approval task. Taken by the kept-capture
  enqueue (inside the dismissal's claim, which already holds the row through
  its status-fenced `updateMany`, and by the repair tool in a transaction of
  its own) around its re-read and find-and-create, and by the outbox worker
  around its send-time decision and the withdrawal it commits with it. Since
  #4324 (`INV-PAY-144`) the keep's decision (`planKeptLateCaptureXeroRecord`)
  takes it FIRST - a no-op inside the dismissal, which holds it - re-reads
  the task there (still DISMISSED), and for a change capture on an invoiced
  booking then takes the change's supplementary-invoice anchor as its last
  lock; the repair tool's `QUEUE_KEPT_LATE_CAPTURE_RECORD` runs it on a
  transaction of its own, so the dismissal and the repair serialise here
  (proven in `kept-change-capture-record.realdb.test.ts`).
  Counterpart writers: the dismissal, reopen and approval claims, which write
  the same row. So a re-keep either finds the live row or, once the worker has
  withdrawn it, queues a new one, and two enqueues can never both insert (the
  active-correlation index therefore never raises inside an interactive
  transaction). Since #3924 round 6 (owner, 8 Oct 2026: "Record receipt, then
  credit") two more take it. A "Paid another way" close of the capture's
  approved card refund takes it third - after `lock(1)` and the Payment row -
  BEFORE it reads whether Xero has the capture's receipt, and queues the
  receipt under it when there is none; since #4324 (review CONC-1) a change
  capture's close takes the change's supplementary-invoice anchor right after
  it, so that read and the queue are made under both. The worker, once its invoice is in Xero,
  takes it again in a short transaction that writes the receipt's link, and
  again in a second that queues a waiting close's bank-transfer note (#3924
  round 7). A change's supplementary invoice released for the capture takes it
  for the same note step once the invoice is sent (round 8), after its own row
  completes - also when an officer's retry of a FAILED one runs it again from
  its own row through the outbox (round 9). The repair tool's
  `QUEUE_PAID_ANOTHER_WAY_REFUND_NOTE` (round 8) and the nightly credit
  check (round 9) run the same step, each in a transaction of its own.
  So a close either reads the receipt in Xero and queues its own note, or
  commits first and is found by the note step; neither can miss the other. It
  adds no cycle: inside the dismissal it is a lock that transaction already
  holds, the worker takes no other lock while holding it, the repair tool
  (and, #4324, the keep's decision and the approval's settlement) take only
  the change's anchor after it, and the close takes it after `lock(1)` and the
  Payment row - and, #4324, re-takes it just before a change capture's
  kept-capture invoice and then that change's anchor. The approval
  task's own resolution and reopen claims take `lock(1)` first or not at all,
  never after the task row (`resolveManualRefundTask#1`,
  `reopenInTransaction#1`); no holder takes
  `lock(1)` or the Payment row after the task row. No provider call is made
  while it is held.

#### Trusted legacy induction baseline (#2361)

- **Trusted legacy induction baseline** —
  `src/lib/induction-baseline.ts` (`runInductionBaseline`, #2361): apply takes
  `LOCK TABLE "MemberInduction" IN SHARE ROW EXCLUSIVE MODE` as the **first
  database statement** in its Serializable transaction. The mode conflicts
  with the `ROW EXCLUSIVE` lock PostgreSQL takes for every insert, update, or
  delete on `MemberInduction`, including cascade deletes, so the command first
  waits for existing direct induction DML and then makes later direct DML wait
  until apply commits. It re-reads the complete active `USER`/`ADMIN`
  real-member population and all of their induction rows only after that lock,
  rebuilds a versioned SHA-256 digest over every safe plan input, and compares
  it exactly with the reviewed dry-run digest before the blocker, no-op, or
  write branches. A concurrent writer that changes the plan therefore makes
  the waiting apply fail with a refreshed report rather than silently taking
  the blocker or no-op path. With a matching digest, apply refuses the entire
  run if any eligible member has a `DRAFT` or `IN_PROGRESS` row visible in that
  locked read, and performs its `createMany` plus digest-bearing audit write in
  the same transaction. Dry run never takes the lock and never writes.

  This is deliberately a table lock rather than a new advisory-lock family:
  PostgreSQL makes ordinary `MemberInduction` DML in
  `src/lib/induction.ts`, application approval, member lifecycle/merge cascade
  paths, and admin induction routes contend **when that DML reaches this
  table**. This does not serialize those workflows' earlier reads, member
  creation/import, other lifecycle writes, configuration changes, or any side
  effect outside this table. From the final dry run through the post-apply
  verification dry run, operators must therefore pause all of the following;
  the runbook makes this freeze mandatory:

  - individual and bulk member updates to `role`, `active`, date of birth, or
    `ageTier`;
  - membership-application approvals, admin and family-request member creation,
    group-booking join acceptance/token claims that can create an active
    `USER`, CSV/member imports, and Xero member imports;
  - membership-assignment saves and roll-forward jobs that can update
    `ageTier`;
  - changes to the chosen actor's `canLogin`, access-role assignments,
    active/archive/cancel state, account deletion, or merge;
  - archive, cancel, reactivate, delete, merge, and other member lifecycle
    operations;
  - induction create, signer assignment/reassignment, sign-off, admin
    completion/override, void, and delete operations; and
  - changes to club identity, age-tier settings, nomination settings, or
    induction-template content and activation.

  None of those actor, `Member`, group-booking join, or configuration writers
  is covered by the `MemberInduction` table lock merely because the baseline
  later reads its result. Their pause is an operational freeze, not a database
  lock.

  The baseline transaction takes no application advisory lock and mutates no
  `Member` or template row, so it cannot invert the global -> lodge -> member
  advisory order. Foreign-key checks can still wait on a concurrent member
  lifecycle transaction; if PostgreSQL detects a deadlock or the transaction
  times out, the whole apply rolls back and the operator starts again from a
  fresh dry run. Do not move validation reads before the table lock or weaken
  the lock mode: either change would reopen the locked
  classification/direct-DML race. Do not claim this table lock freezes the
  wider population or composes with writers before they touch
  `MemberInduction`.

#### Promo-code rows on create and modification (#3827)

- `booking-create-promo.ts` (`resolvePromotionsInTransaction`) takes every code
  a create applies through the same id-keyed protocol as the modification paths
  (#3827): it resolves the typed codes to ids UNLOCKED, locks the rows with
  `lockPromoCodeRowsForUpdate` in ONE sorted-id call, and re-reads them by id
  under that lock (lock raw, read typed — #2289). A row whose `code` no longer
  reads as typed — renamed between the resolve and the lock — is refused as
  "Promo code not found", and a code created or renamed TO the typed text after
  the resolve is never locked, never read and likewise not found; that is the
  outcome the former code-keyed `FOR UPDATE` gave its zero-match case. Booking
  creation has already taken `pg_advisory_xact_lock(1)` and the per-lodge
  capacity lock, so the order is lodge -> promo rows in sorted-id order, and a
  two-code create orders its rows exactly as every other writer does
  (`multi-promo-pricing.test.ts` pins it). No counterpart writer may take a
  promo row and then a lodge lock. The waitlisted create prices before its
  transaction, unlocked, as it always has; the offer re-prices under locks.
  Inside its transaction it holds the lodge key but not `lock(1)`, and each
  redemption's counter write row-locks its code, so it locks every code row
  in one sorted call after the lodge key, before the first redemption (#3827):
  two waitlisted creates naming the same codes in opposite orders would
  otherwise deadlock. No cap is re-read there; the counter write is an atomic
  increment and the offer decides the caps.
- **Every booking-modification path that may write `currentRedemptions`** takes
  the same protocol via `lockPromoCodeRowsForUpdate` / the reprice wrapper
  `lockAndRefreshPromoCodeUsage` (both `src/lib/promo.ts`), *before* its first
  cap read and its first `currentRedemptions` write. All four are covered:
  `booking-modify-plan.ts` (`applyPromoCodeChanges`, the batch-modification
  path — the only one that can touch **two** codes, so it uses the multi-id
  form), `/api/bookings/[id]/guests` (adding guests),
  `booking-date-modification-service.ts` (changing dates) and
  `booking-guest-removal-service.ts` (removing guests). Each of the four has
  already taken the per-lodge capacity lock, so the order is again
  lodge -> promo row. Since #3827 the four share ONE re-price
  (`repriceBookingPromotions`, `src/lib/booking-promotions.ts`): a booking
  carrying several codes has every code row locked in one sorted call before the
  first cap read, then each counter re-read under it; the batch path locks its
  outgoing, kept and incoming codes in one sorted call. A guest's acceptance
  (`booking-guest-acceptance-reprice.ts`) re-prices the same way inside the
  consent transaction, after its `pg_advisory_xact_lock(1)` and lodge lock. The
  in-progress arm of `applyPromoCodeChanges` re-prices no code (#4317 review
  round 4): where its plan capped a carried promotion it scales the stored
  redemptions (`capCarriedPromotionRecords`, `src/lib/carried-promotion-cap.ts`),
  locking every code row in one sorted call first, under the same `lock(1)` and
  lodge key, because the shared writer may lower a counter; it reads no cap. The reprice wrapper also **re-reads
  `currentRedemptions` under the lock**, because a reprice carries a
  `PromoCode` snapshot loaded with the booking before the locks were taken;
  locking and then deciding against a number read outside the lock would leave
  the race open. It has **four** call sites, not three: the batch-modification
  path calls it too, on the branch that re-prices a booking whose promo code is
  not changing (there the multi-id lock is already held, so the call is for the
  refreshed counter and its re-lock is a no-op; the swap branch instead re-reads
  the whole promo row under that same lock). Every caller must then validate
  against the object the wrapper **returns** — validating the snapshot that went
  in would serialise correctly and still decide on a stale number, so the source
  contract in `src/lib/__tests__/promo-reprice-cap-exclusion.test.ts` pins that
  threading at all four sites. A promo **swap** touches two promo rows in one
  transaction (the outgoing code's counter is refunded, the incoming code's is
  charged), so the helper sorts the ids and locks them one statement at a time:
  every caller therefore takes promo row locks in the same global order and two
  opposite swaps cannot build a cycle. The sort is done in the application
  rather than by `ORDER BY ... FOR UPDATE`, so the ordering does not depend on
  the query plan. The lock became load-bearing with #2299: a reprice can now
  *release* a usage slot as well as take one, so check-then-consume must be
  serialised. The helper selects a **constant** through `$executeRaw`
  (`SELECT 1 … FOR UPDATE`) and discards the result — it exists purely for its
  lock and never reads a value out of a raw row, which is the trap #2289
  documents. Because it keys on the immutable `PromoCode.id`, it needs no
  affected-row check: a missing id simply locks nothing and the caller's own
  lookup reports "Promo code not found".
  #2390 added one more read under the same lock and changed what the decision
  produces. The reprice paths pass `capOverflow: "coverExisting"`, which makes
  `validateAndCalculatePromoDiscount` read — still under the lock, and still
  before any write — which members already hold a **beneficial** allocation on
  the booking being repriced, and then divide the remaining allowance among the
  rest instead of refusing. No new lock, no new key, no change of order: the
  same row lock now protects a "who is covered" decision rather than a yes/no
  one. That read must stay ahead of the redemption write for the trigger reason
  documented in `docs/DOMAIN_INVARIANTS.md` — and ahead of the beneficiary list
  itself, because `maxGuestsPerBooking` is spent while that list is built and a
  protected member cut there would be invisible to every later check. The edit
  preview (`/api/bookings/[id]/modify-quote`) runs the same rule off `prisma`
  with no lock — it writes nothing, and a preview that disagreed with the save
  would be worse than one that is momentarily stale. Where they do disagree the
  edit panel shows the SAVE's sentence before it closes, so the member reads the
  outcome that was actually applied rather than the one that was previewed.
- **Cancellation promo releases (#4909, `INV-MONEY-005`).** Every transaction
  that writes a booking `CANCELLED` releases that booking's promo redemptions
  through `releaseBookingPromoRedemptions` (`promo.ts`) in the same
  transaction, once, after its guarded claim. The release updates `PromoCode`
  rows in promo-code-id order, so the promo row is a new participant that
  joins after every key the transaction already holds:
  - `internet-banking-payment-cron.ts` hold expiry, the
    `payment-reconciliation.ts` capacity void and the
    `xero-inbound/invoice-paid-effects.ts` late-capacity cancel: global ->
    lodge -> member-credit (member-owned bookings) -> promo rows. The hosting
    seam, and with it the coverage keys, stays after the release.
  - `booking-cancel.ts`, every claim: global -> lodge -> member-credit -> the
    `Payment` row where the branch takes it -> promo rows, through
    `cleanupPromoRedemption(tx, ...)`, which skips a booking with no code.
  - `group-cancel.ts`, each child's own transaction: global -> child's lodge ->
    booking row -> bed reconciliation -> promo rows.
  - `cron-waitlist.ts` past-date waitlist expiry and the admin review route's
    legacy-draft rejection: global -> lodge -> promo rows. Approval never
    cancels, so it never releases.

  A later `restoreCreditFromBooking` re-takes the member-credit key the
  transaction already holds, so it never waits. Writers whose booking cannot
  carry a code are listed with the reason in
  `cancelled-booking-promo-release-census.test.ts`, which also fails if any
  advisory-lock call follows the release in its function. No key is minted or
  reordered (`INV-LOCK-001`..`INV-LOCK-003`). Draft cleanup, hard delete,
  modification and confirm-pending keep their existing releases. No
  post-commit step of a cancel reads the redemptions: emails use the stored
  booking and payment, and invoice clearing queues an amount.

#### Bunk-pairing room row and the club-theme logo writer (#2322)

- `bed-allocation-bunk-pairing.ts` locks the owning `LodgeRoom` row with
  `FOR UPDATE` before checking and changing one room's bunk-group membership.
  This protocol is independent of the booking/capacity/credit lock cluster.
- **Club-theme logo writer** — `src/lib/club-theme.ts` (`saveClubTheme`, #2322):
  the site-style save transaction locks the `ClubTheme` singleton
  (`$executeRaw`SELECT 1 FROM "ClubTheme" WHERE "id" = 'default' FOR UPDATE``)
  and reads the currently-stored logo back through `tx.clubTheme.findUnique`
  under that lock (lock raw, read typed — #2289), so two concurrent saves
  serialise and can never both delete the same replaced `LOGO` blob (or orphan
  each other's new one). Because `FOR UPDATE` locks nothing when the row is
  absent, the transaction first materialises the singleton with a
  `createMany … skipDuplicates` so a **first-ever** save is serialised too.
  Singleton-keyed; no advisory lock; disjoint from the booking/capacity/credit
  and money lock clusters. The acquisition order is **`ClubTheme` row first,
  then `MediaImage`** — the lock is taken before the blob presence check, the
  row write, and the scoped `deleteMany`. The delete is scoped to
  `kind: "LOGO"`, so a `CONTENT` picker image referenced by page HTML can never
  be collected by a theme save. Under the same lock the incoming `logoUrl` is
  checked to still exist before it is written, which refuses a stale tab's save
  (409) rather than dangling the theme or deleting a blob that is still
  referenced.

  Counterpart writers, and why there is no cycle:
  - **Config-transfer apply** (`src/lib/config-transfer/apply.ts`) takes
    `pg_advisory_xact_lock(hashtext('config-transfer-import'))` and then writes the
    `ClubTheme` row inside its bundle transaction, so the order is advisory ->
    `ClubTheme` row. `saveClubTheme` takes no advisory lock at all, so the two
    orders cannot invert. `recreateBundleMedia` only ever **creates**
    `MediaImage` rows (and reads candidates for byte-identical reuse) — it locks
    no existing `MediaImage` row — so an import never holds a `MediaImage` lock
    while waiting for the theme row. Because an import can hold the theme row for
    the length of a whole bundle, `saveClubTheme` runs with an explicit
    `maxWait` 10s / `timeout` 15s and the site-style route maps an exhausted wait
    to a 503 retry-later rather than a 500.
  - **Image-library delete** (`src/app/api/admin/image-library/[id]/route.ts`) is
    a bare `MediaImage` delete with no surrounding row lock, and is itself scoped
    to `kind: "CONTENT"`, so it can never touch a `LOGO` blob this protocol owns
    — disjoint in both direction and row set.
  - **AI app site-style save** (`saveClubThemeStyle`, same file, ALP-723)
    materialises the singleton the same way, then updates only the colour, font
    and custom-CSS columns: no explicit row lock, no advisory lock, no
    `MediaImage` row. It never reads or writes the logo columns, so it cannot
    delete or orphan a blob, and a concurrent `saveClubTheme` keeps its logo;
    its update's implicit row lock waits on the theme row like any writer, under
    the same `maxWait`/`timeout` and 503 mapping.
  - **Member photo writer** (below) locks the `Member` row and touches only
    `MEMBER_PHOTO` blobs. The two protocols share the `MediaImage` table but
    never the same rows, and neither takes the other's parent row, so they are
    table-disjoint for locking purposes.

#### Login throttle claim (#4609)

- **Login throttle claim** — `src/lib/login-throttle.ts`
  (`claimPasswordAttempt`, #4609, `INV-AUTH-003`): before a password is
  compared, one short transaction ensures the account's `LoginThrottle` row
  (`createMany … skipDuplicates`), locks it
  (`$executeRaw`SELECT 1 FROM "LoginThrottle" WHERE "id" = … FOR UPDATE``),
  reads it typed, decides with the pure policy and, when admitted, counts the
  attempt. Parallel guesses on one account queue on the row, so two failures
  both count and a burst fired the moment a wait ends admits exactly one — the
  gap a bare upsert-increment after the password check would leave, since every
  guess in the burst would pass the check before any failure landed. The key is
  an immutable HMAC id. No advisory key, never composed with any other lock, no
  provider call, and the bcrypt compare runs after commit, so INV-LOCK-001 and
  INV-LOCK-002 ordering is not engaged.

  Password sign-in and `POST /api/auth/change-password` share this claim and
  clear (#4640). Change-password resolves the authenticated member's stored
  email first; its claim commits before bcrypt, and its clear runs after a valid
  current password, before the separate password-update transaction. Neither
  caller holds a Member lock while claiming. There is no new lock site or key
  (`INV-LOCK-003`); the inventory remains the helper's existing row-lock site.

  The wait is bounded (#4637 review), because the threat is many concurrent
  guesses on ONE account and every waiter holds a pooled connection:
  - an unlocked read first refuses an account already waiting, so most of an
    attack never queues on the row (concurrent claims only make that answer
    stricter; a clear racing it costs at most one refused attempt);
  - the transaction sets `lock_timeout` to one second for itself
    (`set_config(…, true)`) and runs with explicit `maxWait` 1 s / `timeout`
    3 s. A claim that cannot have the row within the second gets SQLSTATE
    `55P03` and answers "waiting", uncounted — contention on that account, not a
    store failure. A claim holds the row for milliseconds, so an ordinary race
    still queues and counts;
  - the attempt's instant is taken once the row is held, so on one server's
    clock lock order is time order and `lastFailureAt` never moves backwards;
    replicas' clocks can differ by their skew (app time is still the rule,
    never SQL `now()`).

  Counterpart writers, and why they are safe against the claim:
  - **Clear** (`clearPasswordAttempts`, after a valid password or a completed
    reset) and the **idle sweep** (`sweepIdleLoginThrottleRows`, deleting rows
    whose `lastFailureAt` is over an hour old, from the daily `data-pruning` job
    and a ten-minute timer in a process handling sign-ins, in id-ordered batches
    of 100 so no statement holds rows long enough to push a claim past its
    lock timeout) are `deleteMany` statements, each repeating its condition, with
    no lock of their own. Against a claim holding the row they wait, then
    delete the committed row (the clear: correct, the password was proven) or
    re-check it and skip it (the sweep: the claim just refreshed
    `lastFailureAt`).
  - Either can instead delete the row between the claim's ensure and its lock.
    The lock then matches nothing (count 0), so the claim ensures and locks
    once more inside the same transaction, and gives up as a store failure only
    if the second lock still matches nothing.
  - Any other store failure, including a pool too busy to give the claim a
    connection within `maxWait`, falls back to the per-process count (#1142
    divisor) and never blocks sign-in.

  `src/lib/__tests__/login-throttle.realdb.test.ts` forces each of these on real
  PostgreSQL: two racing failures both count; a burst at the end of a wait admits
  one; two first-ever claims both count; a row held past the lock timeout
  answers "waiting" in about a second, uncounted and without the fallback; a
  clear waits on a held row and then deletes it; the sweep re-checks a row a
  claim refreshed under it and keeps it; and a row deleted between the ensure
  and the lock is re-ensured. The unlocked pre-read, the post-lock instant and
  the store-failure fallback are unit-tested against a mocked client
  (`login-throttle.test.ts`), not on PostgreSQL.

- **Second-factor member row** — `src/lib/officer-factor-reset.ts`
  (`lockMemberFactorRow`, #4618, `INV-AUTH-012`): one
  `SELECT 1 FROM "Member" WHERE "id" = … FOR UPDATE`, taken first and followed
  by a re-read. The officer factor reset (`clearMemberSecondFactors`, from the
  Full Admin route and `pnpm run auth:reset-factors`) takes it, clears every
  factor and stamps `factorsResetAt` and `sessionsRevokedAt` (and, for a
  required officer once officer sign-in is on, sets grace to the earlier of
  its current stamp and the reset, so a missing stamp is written and a stamp
  that sits after the reset is pulled back, in the same `UPDATE`). Each enrolment
  writer (`enrollTwoFactor`, `replaceRecoveryCodes`,
  `verifyPasskeyRegistration`) takes it through `assertEnrolmentNotSuperseded`
  and refuses a session issued before the reset. `deletePasskey` takes it
  before counting what would remain, so two deletes cannot both remove a
  required officer's last factors. `issuePasskeySignInTicket` takes it before
  inserting a discoverable sign-in ticket and re-reads the credential, so a
  reset or removal that commits first leaves no ticket, and one that commits
  second cascades that credential's tickets. Either order leaves no factor the old
  session added. No advisory key and no other row lock in those transactions,
  so INV-LOCK-001 and INV-LOCK-002 are not engaged; the grace start is a
  separate set-if-null `UPDATE` with no lock, and an ahead reset writes that
  stamp only while it is still null, for a required officer who does not yet
  satisfy, and only while the stored reset is still the one that refresh read.
  Proved on PostgreSQL by `officer-two-factor.realdb.test.ts` (one grace stamp;
  a reset closes a required officer's grace and leaves an ordinary member's
  first grace owed; reset racing an enrolment) and by `webauthn.realdb.test.ts`
  (a credential delete under the held member row leaves the waiting ticket
  insert with nothing to issue).

#### Stored password cost upgrade (#5261)

- **Password cost upgrade** — `src/lib/password-rehash.ts`
  (`upgradePasswordHashAfterProof`, #5261, `INV-AUTH-013`): after a password
  is proved at sign-in or step-up, one `member.updateMany` writes the
  current-cost hash `WHERE id = … AND passwordHash = <the proved hash>`, and
  only that column. It is a compare-and-swap: no transaction, no row lock taken
  up front, no advisory key, and the bcrypt hash is computed before the
  statement, so INV-LOCK-001 and INV-LOCK-002 ordering is not engaged and there
  is no new lock site or key (`INV-LOCK-003`).

  Racing writers of `Member.passwordHash`: change-password, reset-password,
  the kiosk password `PUT` in `src/app/api/admin/lodge/route.ts`, account
  erasure and former-member anonymisation. If one commits first, the upgrade's
  guard matches nothing (count 0) and it does nothing more. If one holds the row
  uncommitted, the upgrade's `UPDATE` waits on the row and PostgreSQL re-checks
  the guard against the committed row, so it again matches nothing. If the
  upgrade commits first, the other writer replaces the upgraded hash as it
  would have replaced the old one. Proved on PostgreSQL by
  `password-rehash.realdb.test.ts` (a forced interleaving behind a held row).
  The same suite queues two upgrades of one older hash behind a held row
  (#5342): exactly one writes, and the stored hash is at the current cost and
  still verifies.

#### Once-ever alert sweep against the alert's email row (#5255)

- **Once-ever alert claim** — `src/lib/admin-alert-once-sweep.ts`
  (`sweepOnceEverAlerts`, #5255, `INV-INT-042`) and
  `src/lib/email/attempt-log.ts` (`recordEmailAttempt` with `onceEverClaim`):
  a once-ever claim is written with `awaitingSendSince` set. The alert's email
  row is written in one short transaction after `confirmAlertCooldownSend`, an
  `updateMany` on the claim's `AlertCooldown` row by key and exact stamp that
  clears the mark. The sweep's `releaseUnsentAlertCooldown` is one `deleteMany`
  by key, exact stamp and mark still set, run 15 minutes on. Both statements
  take the one row's lock, so whichever commits first decides: PostgreSQL
  re-checks the loser's guard against the committed row, so a delete after the
  confirm matches nothing (the claim is kept) and a confirm after the delete
  matches nothing (`recordEmailAttempt` throws, no row is written and nothing
  is sent). No advisory key, tier or order (INV-LOCK-001, INV-LOCK-002); this
  entry is the site's registration (INV-LOCK-003). The provider call stays
  after the commit, outside the transaction.

  A late transfer's stored reading has one such claim for two writers
  (`neverArrivedRereadToldKey`, ALP-1223): the inbound cron's alert takes it
  before it sends, and the door that tells its officer to sync takes it with no
  mark, so the sweep never gives that one back. Each is one autocommit write
  after the event's own commit. A cron that finds it held sends nothing; the door
  answers its officer whether or not it won, and the cron leaves a reading to it
  for ten minutes after it finished.

  Reconciled with #4709's give-back of an uncertain claim and the takeover
  callers (`admin-alert-once-takeover.ts`): both delete only a row under their
  own exact stamp, as before; a sweep delete and either one can at worst both
  match the same unsent claim, and only one deletes it. Proved on PostgreSQL by
  `admin-alert-once-sweep.realdb.test.ts` (each order, behind a held row).

  A complaint alert's key names the report and, once the address's block has
  been lifted, how many lifts it had seen (`emailComplaintAlertKey`, #5568). So
  a redelivered report that blocks the address again claims and stores its own
  row, and no sweep, claim or spool file of the earlier block's alert can
  settle it. The sequence, not a forced interleaving, is proved on PostgreSQL
  by `complaint-alert-replay.realdb.test.ts`.

#### Owed admin alert spool (#5297)

- **Owed-alert spool ingest** — `src/lib/admin-alert-spool.ts`
  (`markAlertOwedOrSpool`, `ingestSpooledAlerts`, #5297, `INV-INT-046`),
  called first by `sweepOnceEverAlerts`. Each file is first renamed to a
  `.ingesting-` claim, so of two sweeps only one reads it and a file that
  cannot be renamed is never written; the owed row is written with
  `markAlertOwed`'s plain `create`, a duplicate key ignored, and only then is
  the claim deleted (or renamed aside, never read again). A claim a crash left
  is handed back after an hour. The file itself is replaced by an atomic
  rename, one per key. Nothing here sends:
  the send is the once-ever claim's, registered above. No transaction, no
  advisory key, tier or order (INV-LOCK-001, INV-LOCK-002); this entry is the
  site's registration (INV-LOCK-003).

#### Stranded QUEUED email sweep against the sender's hand-over (#5298)

- **Email hand-over claim** — `src/lib/email/handover.ts`
  (`claimEmailHandover`, `sweepStrandedQueuedEmails`, #5298, `INV-INT-043`),
  called from `src/lib/email/core.ts` (`sendEmail`) and
  `src/lib/cron-email-retry.ts` (`retryFailedEmails`, sweep first). The sender
  moves its own `EmailLog` row from `handoverState` `PENDING` to `STARTED` with
  one `updateMany` guarded on id, `QUEUED`, `PENDING` and attempts 1 (the
  previous release's retry job claims a row the sweep handed back without
  moving it off `PENDING`, and raises attempts), and calls the mail server only
  if it won. Every other write the sender makes to its row
  (`senderEmailRow`: the booking gate, suppression, environment gate, dev-mode,
  SENT and FAILED writes) is guarded the same way: on the claim's own guard
  before the claim, on `STARTED` at the claim's `lastAttemptAt` after it, so a
  sender that stalls past the threshold cannot write over a row the sweep has
  settled. A deferred row (`deferDelivery`, recorded `FAILED`) is not swept until
  the retry job has claimed it, which that job may do after its backoff, so its
  sender's gate writes are guarded on `FAILED`, attempts 1 and a body kept
  (#5616); the job's claim raises attempts, so a write after it matches nothing.
  A write before it that ends the email (`BOUNCED`, "No emails", a copy of the
  site) stops the claim; one that records a fault leaves the row `FAILED` for
  the job to claim. A sender's write answers `written`, `taken` (it matched
  nothing) or `failed` (the database refused it), and the unreadable "No emails"
  alert is dropped on `taken`, not on `failed` (ALP-1065). The retry job
  is guarded the same way (#5569): every write after its claim (a replay's SENT
  or FAILED) on the row as it claimed it, and every write before it (a blocked
  address, "No emails", a booking email with no booking) on the row as it read
  it. A late SENT that matches nothing is only logged, since the email went
  out. The sweep settles a row whose `lastAttemptAt` is strictly older than
  `strandedQueuedAfterMs()`, the greater of 30 minutes and
  `replayInFlightWindowMs()` (up to about 110 minutes with the largest
  transport timeouts), with one `updateMany` guarded on the row exactly as read
  (status, hand-over state,
  attempts, `lastAttemptAt`, and for a re-send a body kept), always moving it
  off `QUEUED`. Both take the one row's lock; PostgreSQL re-checks the loser's
  guard against the committed row, so it matches nothing: a late sender sends
  nothing (`handover_lost`), and a sweep after the sender's claim leaves the row
  alone. The retry job's own `FAILED -> QUEUED` claim now also writes `STARTED`,
  so a crash after it is flagged, never re-sent. That claim is also guarded on
  the row's `handoverState` as read, because a failed replay puts `UNCONFIRMED`
  back from that reading (ALP-1121). No transaction, advisory key,
  tier or order (INV-LOCK-001, INV-LOCK-002); this entry is the site's
  registration (INV-LOCK-003). The provider call stays outside any transaction.

  Reconciled with #5255's once-ever alert row (`recordClaimedEmailAttempt`
  writes the same `PENDING` row in its confirm transaction, then the sender
  claims as above), #4669's `releaseUnreceivedAlertCopies` (touches only
  `FAILED` rows at attempts 1; a sweep re-send keeps attempts at 1 and leaves
  the body, so its count is unchanged; a stranded owner-retried alert
  (`isOwnerRetriedAlertTemplate`: a caller-retried alert, or one sent through
  `sendAdminAlertOnceEverWithTakeover`, whose owner takes a held claim with no
  sent marker over; `admin-alert-once-census.test.ts` pins that set to the
  takeover callers) is never re-sent by the sweep but released the same way,
  `FAILED` at attempts 1 with no body, because its owner sends it again, and
  neither admin alert sender reports its lost hand-over as queued, so that
  owner does; when another
  recipient received the alert, or the retry job holds another recipient's
  copy, the owner has stopped, so the sender fails the
  lost copy with its body kept, guarded like the claim, and the retry job
  replays it) and #4963's Try again (a `FAILED` row
  at the ceiling; the next retry claim writes `STARTED`). Proved on PostgreSQL
  by `stranded-queued-email.realdb.test.ts` (each order, behind a held row; a
  stalled sender resuming through the real `sendEmail`; a sender and a replay
  stalled inside the hand-over; two racing sweeps; a stranded takeover alert; a
  deferred row's stalled sender, either side of the retry job's claim, and its
  late fault, which never has the email sent twice).

#### Member photo writer (epic #171)

- **Member photo writer** — `src/app/api/members/[id]/photo/route.ts` (epic #171):
  the upload (POST) and remove (DELETE) transactions each take
  `$executeRaw`SELECT 1 FROM "Member" WHERE "id" = $1 FOR UPDATE`` and then read
  the existing `photoImageId` back through the Prisma model under that lock
  (lock raw, read typed — #2289) before creating/repointing the blob, so two
  concurrent replace/remove requests for the same member serialise on the
  member row and can never leave a `MEMBER_PHOTO` blob orphaned. Member-id keyed;
  no advisory lock; disjoint from the booking/capacity/credit and money lock
  clusters. The counterpart cleanup writer `deleteOwnedMemberPhotoBlobs` runs
  inside the member-merge and account-deletion transactions and touches the same
  `MEMBER_PHOTO` rows. A photo upload is **not** serialised by the
  member-lifecycle advisory lock, so a live upload for a member *can* be
  in-flight when a merge/account-deletion of that member begins — the member
  stays an uploadable subject (self or admin-on-behalf) until the lifecycle
  transaction commits. What makes that safe and **deadlock-free** is a single
  shared acquisition order that every writer honours: **lock the `Member` row
  first, then the `MediaImage` rows.** The upload takes `Member … FOR UPDATE`
  then `MediaImage` create/deleteMany; the cleanup writers take the `Member` row
  via `member.update` (lifecycle `xeroContactId` null at
  `member-lifecycle-actions.ts`; merge field-merge/`teardownLoserXero` in
  `member-merge.ts`) *before* calling `deleteOwnedMemberPhotoBlobs`. Because no
  writer ever takes a `MediaImage` lock before the owning `Member` row, the two
  cannot deadlock. Do not reorder a `deleteOwnedMemberPhotoBlobs` call ahead of
  its transaction's `Member`-row write. Both cleanup writers also read the
  leaving member's `photoImageId` **fresh under that already-held row lock** —
  the deletion path from its own `member.update … select photoImageId`, the
  merge from a `member.findUnique` after `teardownLoserXero`'s `member.update` —
  never from an earlier in-memory snapshot. That closes an under-deletion race:
  an admin-on-behalf upload landing after the snapshot but before the lock is
  held repoints the member to a NEW blob carrying the *admin's*
  `uploadedByMemberId`; keying the sweep off the stale snapshot would match
  neither that blob's id nor its uploader and orphan it once the member is
  hard-deleted. The fresh locked read supplies the member's current pointer so
  the blob is swept.

  The merge's fresh read is a **whole-row** read of both members, not just
  `photoImageId`, because the same staleness sinks its field-merge WRITE (#2243).
  `Member.photoImageId` is a real FK, so a patch derived from the transaction's
  opening snapshot writes the blob id the racing upload just deleted, and
  Postgres 23503 / Prisma P2003 rolls the ENTIRE merge back as a bare 500 — with
  the preview token none the wiser, because it verifies against that same stale
  snapshot. Both the write patch and the sweep pointer now come from that one
  fresh read. `familyGroupId` is the patch's other real FK and the same story:
  a club admin can delete the `FamilyGroup` (`DELETE
  /api/admin/family-groups/[id]`, behind `requireAdmin`) without taking any
  member-lifecycle lock.

  **The merge REFUSES mid-transaction drift rather than applying it.** The patch
  is derived twice — once from the transaction-opening snapshot (the derivation
  the preview token is verified against) and once from the fresh read — and if
  the two disagree on any field the merge throws a 409
  (`merge_drift_in_transaction`) naming those fields, before anything is written.
  Nothing is saved and the operator re-runs the preview. That keeps the promise
  the rest of the repo's preview/confirm flows make (config transfer's ADR-002:
  *what was previewed is exactly what is applied*) and matches this merge's own
  pre-transaction token check, which already 409s on drift. The original bug
  stays fixed either way: the stale FK value is detected from the fresh read and
  never handed to Postgres, so the failure mode is a plain 409, not a bare 500.

  **The same refusal covers the family links (#2437).** The five Member
  self-relation columns (`parentMemberId`, `secondaryParentId`,
  `inheritEmailFromId`, `inheritEmailChoiceId` — added by #2716, and moved by
  the same generic mechanism as its sibling — and
  `detailsConfirmedByMemberId`) are written by admin
  paths outside the `member-lifecycle` lock (`admin-members-service.ts`, the
  dependents link route). #2445's exclusion of the master's own row from the
  self-relation moves stopped a mid-merge link write corrupting the graph (the
  master as its own parent), but left the SILENT-LOSS arm: a link pointing at
  the loser that lands after the opening snapshot survives the moves
  un-repointed and is quietly nulled by the loser's hard-delete
  (`onDelete: SetNull`) — no error, no audit. Three mechanisms compose to
  close every interleaving. **Step 1 is value-conditional**: the master's
  pointer at the loser is nulled with a `WHERE column = loserId` predicate
  (re-evaluated after blocking under READ COMMITTED), so a pointer that moved
  since the opening snapshot refuses at step 1 instead of being overwritten —
  and a successful null holds the master's row lock to commit, which is what
  makes the step-5 expectation for that column enforceable rather than a
  check of step 1's own write. **The step-3 self-relation sweeps are
  id-bounded** to the rows captured by the in-transaction token re-derivation
  (counts and captured ids come from the same read), so a link that lands
  after the capture is never absorbed onto the master unvetted — it stays
  pointing at the loser. **The step-5 under-lock re-read** then checks all
  three arms: any change to the four columns on either member row beyond the
  merge's own step-1 nulling and step-3 re-pointing
  (`diffSelfRelationLinkState`), and any OTHER row still referencing the
  loser after the moves, 409s with the same `merge_drift_in_transaction`
  refusal naming the changed links in club-admin vocabulary (owner decision
  on #2437, 1 Aug 2026: detect and refuse — deliberately NOT a new
  advisory-lock participant for the link writers, and NOT a DB CHECK
  constraint). Interleavings after the re-check cannot reopen the hole: both
  member rows are FOR UPDATE-locked, and an inbound FK write referencing the
  loser from another row blocks on its KEY SHARE lock against that FOR UPDATE
  and then fails loudly on the FK once the hard-delete commits. The 409 rolls
  the transaction back whole, so the in-transaction `MEMBER_MERGED` audit never
  lands — but the refused attempt is **not** silent: since #2498 a single
  boundary in `executeMemberMerge` writes one best-effort `MEMBER_MERGE_REFUSED`
  audit on the base client, OUTSIDE the rolled-back transaction, for this arm and
  every other merge refusal (`merge_blocked`, `preview_drift`,
  `partner_share_lodge_drift`, the field-drift arm, self-merge, missing member,
  confirmation mismatch). It records the actor,
  both member ids, the refusal code/status, and a non-PII structural summary of
  what drifted or blocked; the write is best-effort so it can never turn a clean
  409 into a 500, and one refusal yields at most one row (owner decision on
  #2498, 2 Aug 2026, taking the convention #2437 deliberately left open).

  **One new row lock, no new lock family.** Immediately before that fresh read
  the merge takes `SELECT 1 FROM "Member" WHERE "id" IN (…) ORDER BY "id" FOR
  UPDATE` over the master and the loser. The loser was already row-locked by
  `teardownLoserXero`'s unconditional `member.update`; the master was not, and
  that open window could strand an orphaned `MEMBER_PHOTO` blob (a concurrent
  on-behalf upload for the MASTER commits blob M2, the merge overwrites the
  pointer with the loser's absorbed value, and the loser-only sweep never touches
  M2) as well as producing avoidable drift 409s. Both ids are locked in **one
  id-ordered statement**, the same ordering rule as the two advisory locks at the
  top of the transaction, so it cannot deadlock against the mirror merge. Order
  against `MediaImage` is unchanged: this is a `Member` lock, still taken before
  any `MediaImage` write.

  What that row lock does **not** close: it protects the two `Member` rows, not
  the rows their foreign keys point AT. A concurrent `FamilyGroup` delete can
  still abort the merge — now by deadlocking against this lock (Postgres 40P01)
  rather than by writing a stale value (23503). Closing that would need the
  family-group writers to join the member-lifecycle lock family and is out of
  scope. Locking the master earlier (before the guards and the self-relation
  pass) rather than only before the field write was considered on #2437 and
  deliberately **not** taken — the master stays unlocked until step 5, and the
  family-link drift re-check above is what closes that window.

#### Alpine Central Server connection and version recorder (#4436)

- **Alpine Central Server connection and version recorder** —
  `withServerNzConnectionTransaction` (`src/lib/servernz-config.ts`, #4436)
  runs request capture, address replacement (`saveServerNzConnectionSettings`,
  the settings route) and key replacement (`setServerNzApiKey`, the credentials
  route) under `lockServerNzSettings`. It materialises the singleton
  with `createMany(skipDuplicates)` before locking, then reads mutable state.
  Order: settings row first, credential row second, credential audit last;
  there is no advisory key (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`).
  Address replacement commits the new address, credential deletion (and its
  audit) and answer reset together. Key replacement likewise resets answers
  in its credential transaction. The fence hands its work a branded
  `ServerNzConnectionTx`, and the address write, key removal and answer reset
  require that type, so a call outside the fence does not compile. Request
  builders read the address and uncached decrypted credential through that
  transaction client, release the lock, then send HTTP using the captured
  identity. A warmed cross-process credential cache cannot pair an old key
  with a new address.
  Every request therefore serialises on the settings row's `FOR UPDATE`; the
  hold is short, two reads and no HTTP, so requests queue only briefly.
  `recordServerVersionIfCurrent` (`src/lib/servernz-version-record.ts`, #4366)
  takes the same settings lock after HTTP, re-reads the address and credential
  version and records only for the captured identity. A recorder first has its
  answer cleared by replacement; a replacement first makes the recorder reject
  the old identity. Both transaction boundaries allow a 150s timeout and 10s
  pool acquisition maxWait, including a bounded wait behind a lodge merge.
  The recorder alone can see an absent row and then records nothing. Other
  settings writers take no credential lock, so cannot invert this order.
  Since the #4262 review the fence is one helper,
  `withCurrentServerNzConnection` (and `serverNzAnswerWriter`, which throws
  `ServerNzConnectionChangedError` on a refusal), in the same module: the
  version recorder and every write of the Other lodges download (below) run
  through it, in the same order. No HTTP runs inside these transactions
  (`INV-INT-027`), and they remain disjoint from booking/capacity/credit and
  money clusters. The #4436 race suite forces a sync and address move in both
  orders, including a warmed old-key cache, and a sync holding the old address
  while the move and a new key's save queue behind it.
  Since #4470 four more writers join, with no new lock. Key replacement
  carries the address its setup page showed and, after the settings lock,
  re-reads the stored address. It refuses with `ServerNzAddressChangedError`
  (the credentials route's 409), having written nothing, when another save
  moved it, so a key issued by the old server never lands beside the new
  address. A key saved first is removed by the move queued behind it.
  Address replacement also deletes the old server's `push_secret`, and the
  `push_registered_url` it was issued for, in its transaction, after the API
  key (settings row, `api_key` row, `push_secret` row, `push_registered_url`
  row, audit); key replacement deletes them after the new key (settings row,
  `api_key` row, `push_secret` row, `push_registered_url` row, answer reset,
  audit). `ensurePushRegistration` stores a newly issued secret and its
  callback address through `serverNzAnswerWriter` for the identity its
  registration was sent on (settings row, credential read, `push_secret`
  write, `push_registered_url` write, audit), so a registration in flight
  across a move stores nothing and the next pass registers with the new
  server. It also registers again when the stored address differs from this
  site's only in how it is written; a registration stored for another origin
  (host name or port) is never taken over by the pass (a restored or staging
  copy would otherwise steal production's), only by a key save. The credentials route also runs it
  (`registerAfterKeySave`, triyder/AlpineClubBookingsNZ#97) after the key
  save's fenced transaction has committed, never inside it: the same fenced
  store, no new lock, and its provider call outside every transaction. The message-board mirror (`runMirrorSync`)
  writes each page through `serverNzAnswerWriter(page.sentOn)`: post
  create/update/removal, failure count, cursor and last-sync time, each one
  short transaction (settings row, credential read, then the `ClubPost` row
  lock and re-read before any `ClubPostImage` row, or the settings write; see
  "Message-board posts and their images" below). Every cursor and
  failure-count write also re-reads the stored cursor pair and failure count
  under the lock and refuses if any moved since the pass read or last wrote
  them (`writePosition`). A refusal stops the pass; its single-flight claim
  (`commsSyncStartedAt`) stays on the global client. Since #4586 the release
  is an `updateMany` matching the exact stamp the claim wrote, so a pass whose
  claim went stale and was taken over clears nothing, and the second pass's
  claim stands until it ends. Since #4588 every page write also re-reads that
  stamp under the settings-row lock and refuses once another pass holds the
  claim, so a taken-over pass writes nothing more and stops as
  `claim-taken-over`. The three recorders in
  `servernz-settings.ts` (download, upload watermark, version) require a
  branded `ServerNzAnswerTx`, which only `withCurrentServerNzConnection`
  mints after its identity check, so calling them outside the fence does not
  compile. The download's and the mirror's other writes are held to the fence
  by source censuses (`servernz-version-record.test.ts`,
  `club-post-mirror.test.ts`), not by type. The race suite forces a key save
  against a move in both orders, an address move under an in-flight download
  and under an in-flight mirror page, a push registration across a move, and
  a key replacement removing the push secret.

#### Owned-lodge list, Other lodges and central lodge link writers (#4485)

- **Owned-lodge list writer, and every Other lodges download write** —
  `src/lib/servernz-settings.ts` (`lockServerNzSettings`, triyder/AlpineClubBookingsNZ#64), through the
  connection fence above (#4262 review): `downloadOtherClubsFromServer` builds
  one `serverNzAnswerWriter` for the identity its pull was sent on
  (`OtherLodgesPullResult.sentOn`: the stored address and API-key credential
  version captured before the request), and EVERY write it makes from the
  answer goes through it: the hides of deleted lodges with their unlinks and
  audit row (one transaction), each merge's create, keying and guarded update
  (`mergeDistributedLodge`), and the record step. Each is one short
  transaction that takes `$executeRaw`SELECT 1 FROM "ServerNzSettings" WHERE
  "id" = $1 FOR UPDATE`` first, re-reads the address and credential version,
  and writes only while both are unchanged; otherwise it throws having written
  nothing and the download stops, recording nothing. So an answer from a
  connection replaced while the request was in flight hides, unlinks, creates
  or renames nothing, not only its cursor and owned list. Order: settings row,
  credential read, then `OtherLodge`/`Amenity`/`Lodge` rows and the audit row;
  the admin other-lodge writers take no settings lock, and the Central lodge
  writer takes the settings row before its `Lodge` row, so none inverts it.
  The record step also re-reads the cursor and keyed
  marker under the lock, so a download that ran while another recorded writes
  nothing back. Since triyder/AlpineClubBookingsNZ#69 the owned list is stored by central id as the server
  sent it, so an admin's rename of the club's own lodge no longer rewrites it
  and no longer takes this lock. Singleton-keyed; no advisory lock; disjoint
  from the booking/capacity/credit and money clusters. A missing settings row
  refuses every fenced write (no stored address matches).
- **Other lodges upload watermark** — `uploadOtherClubsToServer` (#4485)
  records through `serverNzAnswerWriter` using the identity from the sender
  captured by `prepareOtherLodgesUpload`. Row selection uses its settings snapshot,
  so replacement before capture cannot carry an old watermark
  onto the new connection. The provider call finishes before the settings-row
  fence is taken; the order is settings row, credential read, watermark write.
  A replaced connection refuses the write. Connection replacement clears both
  Other lodges transfer positions and the shared-feed cursor and poison tracking
  in the same transaction as the address or key change.
- **Central lodge link writer** — `saveCentralLodgeLinks` in
  `src/lib/central-lodge-link.ts`, called by `PUT /api/admin/lodges/[id]/central-lodge`
  and by the setup page's link step (`/api/admin/alpine-server/lodge-links`)
  (triyder/AlpineClubBookingsNZ#62; #4262 review): in one transaction it first takes the settings row lock
  (`lockServerNzSettings`) and re-reads the owned-lodge list under it, so a
  download recording a new list (which unlinks deleted ids under the same
  lock) cannot land between the ownership check and the write; then it takes
  `$executeRaw`SELECT 1 FROM "Lodge" WHERE "id" = $1 FOR UPDATE`` on each row
  it saves, in id order, re-reads the link it is replacing (refusing a save
  whose caller expected a different link), clears any link moving between the
  rows, writes each new `Lodge.centralLodgeId`, and writes its
  `LODGE_CENTRAL_LINK_UPDATED` audit row on the same transaction client. Order:
  settings row, then `Lodge` row — the Other lodges download's own order (its
  hides and record-step unlink), so neither can wait on the other in reverse.
  Two saves serialise, the second reads the first's link as its "before", and
  no audit row describes a transition that never happened. A save refused for
  ownership (400) writes nothing; one refused by the unique index (409) rolls
  back; neither leaves an audit row.
  The transaction uses the settings fence's bounded wait
  (`SERVERNZ_TRANSACTION_OPTIONS`). No advisory lock; disjoint from the
  booking/capacity/credit and money clusters.

#### Message-board posts and their images (#4586, #4588)

- **Message-board posts and their images** (#4586, #4588): every writer that changes
  both a `ClubPost` row and its `ClubPostImage` rows takes the **post row
  first**. `ClubPostImage.postId` cascades on delete, so a post delete reaches
  the image rows after the post. Taking the images first deadlocked an admin
  removal against a mirror tombstone or retention on the same post.

  | Writer | Order |
  | --- | --- |
  | Mirror upsert and tombstone (`club-post-mirror.ts`) | Settings row (the page's fence, which since #4588 also refuses unless `commsSyncStartedAt` is still this pass's claim stamp), then `$executeRaw`SELECT 1 FROM "ClubPost" WHERE "serverPostId" = $1 FOR UPDATE`` (`lockMirroredPost`) and a re-read under it; create or update, or delete, then image rows. A zero count is not found. A row this club removed is never rewritten; a "hidden" tombstone scrubs it to a marker (author and origin name blanked, its reports and image rows deleted under the post lock), and a "removed" one deletes it (#4588). |
  | Admin removal (`removeClubPost`, `club-posts-admin.ts`) | Status-guarded `updateMany` (`removedAt: null`) takes the post row; images and share state re-read under it, then the image rows deleted. A lost claim is a no-op, or not found when the row is gone. Files deleted after commit. |
  | Retention (`runClubPostCleanup`, #4588) | Batches of 200: `$executeRaw`SELECT 1 FROM "ClubPost" WHERE "id" IN (…) ORDER BY "id" FOR UPDATE``, the images re-read under those locks, the posts deleted (image rows by cascade); the files after commit. Its single-flight claim (`cleanupStartedAt`) is released, since #4590, only while it still holds the stamp this pass wrote. |
  | Share send and stamp (`shareOnePost`, `stampShare`, `club-post-sharing.ts`, #4588, #4590) | Before the send, the CLAIM (#4590 review, #4592): `clubPost.updateMany` taking `shareRequestedAt` off our post and setting `shareSentAt` (#5246), guarded on the value read and on no `sharedAt`/`serverPostId`; a count of 0 sends nothing. Every write that records the result clears `shareSentAt`. So the remote send is at most once: a second caller, a failed stamp, a database outage or a process killed mid-send leaves no request to re-send. Only a share the server did NOT take puts the request back (a retryable failure, or a version pause); if that write fails the share is lost, never duplicated. After acceptance, the stamp: settings row (`lockServerNzSettings`), then, only when the mirror already copied our own post under the server's id, our post and that copy (`SELECT 1 … WHERE "id" IN (…, …) ORDER BY "id" FOR UPDATE`), the copy deleted (image rows by cascade, files after commit) and our post stamped while it holds no id or this one. Retried with the id already returned: the locked stamp, then `clubPost.updateMany` of our post alone while its `serverPostId` is null (no settings lock; the unique `serverPostId` refuses it while a mirror copy holds the id), then the locked stamp again. Every exit names the server id: a copy that is not ours, or a different id already held (never overwritten), is a final failure, and so are all three attempts failing; each stores the id in `unrecordedServerPostId` and the reason in `shareError` (#5246). A post deleted meanwhile leaves the id in the error log only; that last write failing leaves `shareSentAt` set too. The admin's message-board screen lists all of these under "Sharing problems" (docs/guides/message-board.md). |
  | Member post create (`createClubPost`) | One transaction since #4590: inserts the new post, then claims the member's unclaimed images (`updateMany`, `postId: null`), and rolls back, refusing the post, when fewer are claimed than the body names (an upload the orphan sweep deleted first). Nothing else can hold the new post. |

  Retention and the share stamp take two or more posts in id order. Two other
  writers update many posts in scan order, not id order, and take no image
  row: member merge, which moves `ClubPost.authorMemberId` from the loser to
  the master in one `updateMany` (`member-merge-relations.ts`,
  `member-merge.ts`), and member deletion, whose `onDelete: SetNull` clears
  the same column. Either can meet a retention batch in the opposite order on
  two posts; PostgreSQL detects that deadlock and aborts one transaction, a
  risk the single `deleteMany` retention used before #4588 carried too.
  Making those writers id-ordered is not done here. Post-only writers (hide, edit, the
  share's failure record, the withdrawal stamp, the mirror's own-post takedown,
  and since #5246 `withdrawOutstandingCopies`' guarded clear of
  `unrecordedServerPostId` and `dismissShareOutcome`'s clear of
  `shareSentAt`, guarded on the 15-minute grace) take no image row, and none
  takes an advisory lock (`INV-LOCK-001`): each is one guarded `updateMany`
  or `update` on the post row, and none writes `shareRequestedAt`, so none
  can cause a send. The withdrawal stamp is guarded on `withdrawnAt: null`
  since #5246, so when the admin's **Withdraw the shared copy**, a removal and
  the withdrawal sweep race on one post, each sends its DELETE (the server
  answers the later ones 404, which counts as confirmed) and only the first
  confirmation writes. The image-only writers touch no post row: upload, and the
  orphan sweep, which since #4588 deletes one row at a time and only while
  `postId` is still null, deleting a file only for a row it deleted, so a
  claim committing first keeps its image and a single-row delete cannot
  deadlock against the claim's multi-row update. No advisory key; disjoint
  from the booking/capacity/credit and money clusters.
  `club-post-mirror-concurrency.realdb.test.ts` holds a tombstone and an admin
  removal of one post after their first lock in both orders (neither
  deadlocks; the images-first order deadlocks in both), and since #4588 a
  pass taken over mid-pass, a claim queued ahead of the orphan sweep on one
  upload, and a mirror update adding a picture to a post retention is
  expiring.

#### Deletion-request approval release (#2627)

- **Deletion-request approval release** — `src/lib/deletion-request-decision.ts`
  (`releaseDeletionRequestApprovalClaim`, #2627): takes
  `$executeRaw`SELECT 1 FROM "DeletionRequest" WHERE "id" = $1 FOR UPDATE`` as the
  first statement of its transaction, reads the claim's holder and note back
  through the Prisma model under that lock (lock raw, read typed — #2289), and
  only then performs the guarded `APPROVAL_IN_PROGRESS -> PENDING` transition; the
  route writes the `member.deletion_approval_claim_released` audit row with the
  awaited `createAuditLog` on the same transaction client, so the record and the
  transition commit or roll back together. The lock exists for the ATTRIBUTION,
  not for the transition — the transition is safe on its guard alone, but the
  holder it nulls has to be read at the same serialised point or an ABA
  interleaving records an admin whose claim was never displaced. Request-id keyed
  on an immutable cuid, so the zero-match exception above cannot bite (a zero
  count means the request itself is gone, which is emphatically not a held claim);
  no advisory lock; disjoint from the booking/capacity/credit and money clusters.
  Counterpart, and why there is no cycle: the approval finalisation takes the
  future-partner-shared-allocation and member-lifecycle advisory locks, then this
  row (through its own guarded `updateMany`), then the `Member` row. The release
  takes this row and inserts an `AuditLog`, which carries no FK to `Member` and so
  takes no `Member` lock at all — one lock each way, no inversion. Because the
  finalisation legitimately holds this row from its claim to its commit, the
  release runs with explicit `maxWait` 10s / `timeout` 15s — deliberately longer
  than the finalisation's own default 5s budget, so a release loses to it on the
  guard rather than on the clock — and the route maps P2028/P2034 to a 503
  retry-later (`DELETION_REQUEST_RELEASE_CONTENDED`) rather than a bare 500, the
  same shape as the club-theme logo writer above. Before the release existed as a
  transaction it was an auto-commit `updateMany` that blocked and then returned
  the mapped 409, so the 503 keeps a contended release actionable instead of
  regressing it to an opaque failure. Both winner orders, the release/audit
  atomicity, and the rejection guard's own lock wait are forced against real
  PostgreSQL in `adult-member-hosting-queue-merge.realdb.test.ts`.

#### Capture-receipt manifest: the capture's PaymentTransaction row (#4525)

- **Capture's PaymentTransaction row** — `src/lib/member-money/internal/capture-receipt-manifest.ts`
  (`recordCaptureReceiptManifest`, Ledger M13): `SELECT 1 FROM "PaymentTransaction"
  WHERE "stripePaymentIntentId" = … FOR NO KEY UPDATE` (the column is unique). Each
  capture sender calls it after storing a Xero payment id, outside any transaction
  of its own; it runs in a short transaction of its own that takes this row lock
  first, then reads the capture's receipt and the cents other receipts already
  cover, and inserts the manifest. The insert's foreign key takes the usual
  `FOR KEY SHARE` on the `Booking` row; only a delete or a `FOR UPDATE` of that
  row makes it wait, and the one `FOR UPDATE` writer (`requested-room-write.ts`)
  touches no `PaymentTransaction` row. So two receipts of one capture are
  planned one after the other and cannot both spend its cash
  (`capture-receipt-manifest.realdb.test.ts` races two on PostgreSQL). No advisory key and
  no `lock(1)` (`INV-LOCK-001`: a manifest changes no booking status or settlement
  money). Counterpart writers: every ordinary update of that row (its status,
  refunded total or Xero link), each of which waits at most for this short
  transaction; it waits on nothing they hold but the row, so no cycle. A capture
  with no row takes no lock: the manifest's unique keys still refuse one key
  twice, but two receipts under different keys are then not planned one after
  the other. Reconciled against the last ten merged PRs touching these senders
  (#5119, #5131, #5136, #5100, #5054, #5018, #5017, #4900, #5003, #4785), none of
  which adds a lock or transaction to them.

#### Xero cash-credit refresh: the refresh cursor row (#5204)

- **`XeroSyncCursor` row (`XERO_CASH_CREDITS` / `default`)** —
  `src/lib/xero-cash-credits.ts` (`applyXeroCashCreditSnapshot`): no explicit
  `FOR UPDATE`. The write transaction first inserts the cursor row if missing
  (`ON CONFLICT DO NOTHING`), then advances it with one status-guarded
  `UPDATE … WHERE "cursorDateTime" IS NULL OR "cursorDateTime" < <this read's
  start>`. That UPDATE's row lock is held to commit, so two refreshes (the daily
  cron task and an officer's Refresh) write one after the other, and the one whose
  read began earlier re-checks the condition after waiting, matches nothing and
  writes nothing. Only then are `XeroCashCredit` rows written, each again guarded
  on `syncedAt`. Order: cursor row, then `XeroCashCredit` rows. The Xero reads run
  before the transaction. No advisory key and no `lock(1)` (`INV-LOCK-001`: the
  snapshot changes no booking status, capacity, credit or settlement money).
  Counterpart writers: none. The spend and the return of backed credit read
  these rows and never write one; a later writer that does must take the cursor
  row before any `XeroCashCredit` row. `xero-cash-credits-sync.realdb.test.ts` races two refreshes on
  PostgreSQL.

#### Adding a row lock: update this inventory (#2623)

Do not add or compose a row lock without updating this inventory and documenting
its order against every advisory- and row-lock counterpart. **Every lock strength
counts** (#2623 T9(d)): `advisory-lock-guard.test.ts` used to census the literal
`FOR UPDATE` only, so the six non-test `FOR KEY SHARE` statements this repository
ships — the hosting queue participant fence, the booking-request linked-member hold,
the coverage drain's claimed-identity lock, the incident actor lock and the two Xero
contact reservations — appeared in no counted inventory at all, and were exempt from
the "lock raw, read typed" rule for the same reason until that rule was widened.
Nothing escaped: all six select a constant through `$executeRaw`. A seventh written
as `$queryRaw` projecting columns would have passed every gate. The census now
matches `FOR UPDATE`, `FOR NO KEY UPDATE`, `FOR SHARE` and `FOR KEY SHARE`, and
ignores double-quoted string literals so prose inside an error message is not
counted as a statement.

### Member merge — dual member-lifecycle lock (E11 #1937)

#### Merge's key order: policy set, lodges, lifecycle, partner links

`executeMemberMerge` (`member-merge.ts`) first takes the adult-member hosting
policy-set key, then the merge-only partner-share **lodge** prefix (#2595 — every
affected lodge capacity key in sorted order, and deliberately no global cohort
key), then holds **two**
`member-lifecycle:<memberId>` advisory locks at once — one for the master, one
for the loser. It next pre-derives every member who participates in the merge's
prospective parent or surviving-partner topology and acquires that complete,
sorted set of `member-partner-link:<memberId>` keys. All are acquired at the top
of the single merge transaction, before any read that decides a write, and each
lock family is acquired in **sorted id order**
(`[masterId, loserId].sort()`, smaller id first) so a
merge and its mirror (a merge started from the other direction, or a concurrent
archive/delete of either member) can never deadlock. Because the keys share the
`member-lifecycle:` namespace with `member-lifecycle-actions.ts`, a merge also
mutually excludes any archive or delete of either the master or the loser.

The `member-partner-link:` tier is the last one merge takes, and it is there for
two reasons that are one reason: merge **writes** partner links (step 2 re-points
the duplicate's links onto the master, dropping the ones that would give the
master two confirmed partners) and, since #2595, **reads** them to decide which
future shared doubles step 3b deletes. The CONFIRMED partial unique indexes are
per side (`memberAId`, `memberBId`), so the database alone cannot enforce "at
most one confirmed partner" — only this key can. Merge takes it in the same
relative position as the reviewed move (`bed-allocation-move.ts`:
member-lifecycle **then** member-partner-link), so it adds a second holder of an
existing edge rather than a new edge. A holder of this key never waits for
another advisory key a merge holds. A partner claim does wait for rows while it
holds the key (ALP-1253): the group, the membership, the token, both `Member`
rows and the parent/partner exclusion row. That is still safe,
because a merge takes no row before its partner keys: a merge waiting here holds
only advisory keys.
The policy key is held through all relation moves, hosting re-evaluation writes,
and loser deletion. A concurrent policy reconciliation therefore either inserts a
complete pre-merge loser-owned queue row before merge starts (which the relation
sweep moves to the master), or waits and reads the surviving booking owner after
merge commits. It cannot insert a loser-owned row after the sweep for deletion to
cascade away, nor race the deleted FK into a policy-save failure.

Since #4517 M5c merge also takes both members' **credit-ledger** keys, sorted,
but only as a try-lock, first in each participant attempt (after any lodge key
that attempt adds, before any row move or `Member` lock), never waiting; a busy
key rolls the attempt back and retries (see "M5c credit writers and member
merge's credit transfer").

The hosting drain is the other multi-key participant: it may hold the claimed
owner and actor keys, also sorted and de-duplicated, to exclude merge before
relation moves begin for an already-existing queue row. It takes the hosting
policy-set first; no other member-lifecycle participant takes that policy key, so
this edge is one-way. Policy CRUD and configuration transfer share the policy-set
key for their complete enumerate-and-enqueue transaction: policy first creates a
complete loser-attributed row that merge moves, while merge first makes the policy
writer wait and enumerate the survivor after commit. Configuration transfer keeps
its wider fixed prefix — config-import → minimum-stay policy-set → hosting
policy-set — and no provider call moves inside either transaction.

Ordinary booking/member producers do not take the policy-set key. Their #2597
handshake takes the standing subject `Member FOR UPDATE NOWAIT` before its first
fan-out read, then one exact, sorted `Member FOR KEY SHARE NOWAIT` statement per
high-level enqueue seam containing every planned source owner plus the non-null
actor. The booking-request hold takes the matching lodge → exact sorted linked
`Member FOR KEY SHARE` path and re-reads active/archive state before its versioned
claim. Merge takes the blocking counterpart in the same savepoint as its
relation moves (#4876): `Member FOR UPDATE` over master, loser and every
ancillary owner in the bounded survivor-attendance/captured-booking plan, all at
once, waiting for at most one of them at a time and holding none of those rows,
and none of the moves, while it waits (#4855, #4876). It then re-plans under
those rows, refuses any row still naming the duplicate (#4855), takes sorted
coverage-owner keys, runs the late owner and actor queue
sweeps, emits actorless merge work under the exact participant proof, and deletes
the loser. A plan mismatch returns 409; it never acquires a participant late.

That gives both commit orders a safe result. An ordinary producer that already
holds key share finishes its attributed queue write before merge's `FOR UPDATE`
can proceed, so the late sweep moves it. A merge that owns `FOR UPDATE` makes the
ordinary `NOWAIT` fail before any queue write, rolling back the complete caller
transaction. Repeated bulk calls also try coverage-owner keys without waiting; a
later conflict rolls back earlier calls instead of forming a hold-and-wait cycle.
The composed merge order is **hosting policy-set → every affected lodge key in
sorted order, and no global cohort key (#2595) → sorted member-lifecycle →
sorted member-partner-link (#2595) →
[savepoint: relation moves, then master/loser/ancillary Member FOR UPDATE, all
at once; on contention the savepoint rolls back and merge waits for one Member
row holding no row it wrote (#4855, #4876)] → under-lock re-plan →
residual-reference refusal (#4855) → sorted coverage-owner → unresolved Xero contact-create proof re-check →
late owner+actor sweeps → Payment attribution, sorted `NOWAIT` (#4823) →
unbacked shared-double reconciliation (#2595) →
actorless enqueue → loser delete**. #2595 adds two tiers: the lodge prefix at the
TOP, before the member-lifecycle pair (see "Merge joins the bed-allocation
cohort" below for why it cannot sit at its point of use), and the partner-link
pair immediately after it, matching the reviewed move's order.

#### Merge's Member-row fence: Xero contacts and account deletion

`XeroSyncOperation.localId` is deliberately FK-less, so each provider contact
CREATE first commits one exact `RUNNING` reservation in a short transaction that
holds the target Member row `FOR KEY SHARE`. Only after that transaction commits
does the Xero provider call begin. Preview and execution block on that active
reservation; execution repeats the query after the complete Member/coverage-owner
lock set. If merge already owns `FOR UPDATE`, the reservation waits, then finds
the deleted member and never reaches Xero. If reservation wins, merge sees it and
rolls back. This closes the post-check provider race without putting Xero inside a
transaction or adding an advisory-lock tier.

Member-scoped contact UPDATE uses the same row protocol. Before authentication
or provider work, a short transaction takes the exact target `Member FOR KEY
SHARE`, re-reads the deleted marker, current `xeroContactId`, and complete
contact payload, then builds and commits the `RUNNING` UPDATE operation from
that locked snapshot. The request sent after commit is that same authoritative
snapshot, never the caller's earlier closure. After Xero returns, a second short
transaction takes that Member `FOR UPDATE`, re-checks the same contact id, and
changes the operation to `SUCCEEDED` together with the canonical CONTACT ledger
upsert. Merge and account deletion re-check every RUNNING member CONTACT UPDATE
while holding their participant Member rows. Update-first therefore keeps the
member alive until operation/link completion; lifecycle-first makes the waiting
reservation observe a missing, anonymised or relinked member and call no
provider. If merge first fills a surviving master's phone, address, or email,
the waiting UPDATE sends those post-merge values. A Member UPDATE retry follows
the same locked rebuild and must never fall back to the stored request payload,
which can contain stale PII.

Inbound webhook reconciliation, admin bulk contact sync/import, historical
canonical-contact backfill, managed contact-group completion, and name-order
repair share the same Member-row family. Every local PII fill,
`Member.xeroContactId` write, and reconstructed/refreshed FK-less CONTACT link
takes the exact Member `FOR UPDATE`, re-reads the deleted marker and current
contact id (plus still-blank fields for PII), then commits the
pointer/link/ledger work in one short transaction. Name repair uses the outbound
UPDATE reservation above and is sent only after its reservation commits.
Provider reads and writes remain outside those transactions.
Inbound/backfill-first therefore commits before merge/deletion can
continue, after which lifecycle teardown removes the loser's/deleted member's
FK-less contact link and privacy fields; lifecycle-first makes the waiting
inbound writer observe a deleted, anonymised, or relinked member and write
nothing. A pre-lock contact/email match is only a candidate and is never
authority to restore local PII.

Manual Xero linking uses the symmetric member-row fence. Provider contact lookup
and cache refresh remain outside transactions; the short local link transaction
then takes the exact target `Member FOR UPDATE`, re-reads an ambiguous active
contact-create reservation under that lock, and writes the member link only when
none exists. The `Member.xeroContactId` write and canonical CONTACT
`XeroObjectLink` upsert commit in that same transaction; the FK-less ledger row
must never be written after releasing the Member lock because merge could delete
the losing member in that gap. If create reserved first, Link returns the fixed
privacy-safe 409 and writes nothing. If Link locked first, the create
reservation's waiting `FOR KEY SHARE` resumes after the link commits, re-reads
the authoritative `Member.xeroContactId`, and refuses before reserving or calling
Xero. The same privacy transaction clears `Member.xeroContactId` and deactivates
every active Member CONTACT ledger row, so a change that completed before
deletion cannot leave an active identity link. An ambiguous
`CREATE_IN_PROGRESS` member page therefore offers only authoritative refresh;
the stronger `PROVIDER_CREATED_LINK_PENDING` state still offers Link as its
recovery action while suppressing another Create.

Inside that same link transaction — manual Link, the inbound patch, and
`findOrCreateXeroContact`'s phase-2 write — a canonical link commit also closes
the provider-created create it has just completed
(`closeProviderCreatedContactRecoveryForLinkedContact`). It is a status-guarded
`updateMany` on `status: "FAILED", manuallyResolvedAt: null` restricted to rows
whose recorded `resolvedContactId` equals the contact being linked, so it is
idempotent, a lost claim against the admin resolve action writes nothing, a
`RUNNING` reservation is never touched, and a create that made a *different*
contact stays open as the genuine duplicate it is. Because the close shares the
Member `FOR UPDATE` with the pointer and ledger writes, merge and deletion can
never observe a linked member with that operation still blocking them. Merge,
deletion and the member detail display read the blocker through one predicate
(`findMemberContactChangeMergeBlocker`), so the display cannot report a clean
state for a member either lifecycle operation is refusing.

Account deletion composes the same fence with its existing lifecycle order. While
holding the target `Member FOR UPDATE`, deletion re-checks the complete active,
provider-created, or stale-unknown contact-create blocker before anonymising.
Create-first therefore makes deletion return its safe recovery contract without
changing the member. Deletion-first makes a waiting create reservation, manual
Link, provider-returned local-link phase, or inbound contact writer re-read the
canonical deleted marker and refuse before any new provider call or local
attribution. Provider calls stay outside all of these transactions.
Real-PostgreSQL races pin both winner orders for deletion/merge versus
create/manual Link/inbound reconciliation/historical backfill, including no provider
reservation/call/link when lifecycle wins and no dangling FK-less link when
merge or deletion completes.

The deletion side of that fence takes the row lock and re-checks the blocker set,
but deliberately does **not** re-read the deleted marker as a refusal (#2627).
Deletion is what writes that marker, so asserting it there made a member who had
already been through an approved self-service deletion permanently impossible to
hard delete — the fence raised `XeroMemberUnavailableError`, which no delete path
catches or maps, so the operator got a bare 500 with no code and no remedy.
Anonymisation has already torn the contact linkage down (`Member.xeroContactId`
nulled, every active Member CONTACT ledger row deactivated), so Xero
availability is not a question that applies to such a member. The
contact-*writing* participants still assert it, which is what makes
deletion-first refuse them.

Approve, reject and release of one `DeletionRequest` share a separate exact-row
winner protocol: a guarded `updateMany` naming the exact status it transitions
FROM is the only authority for any transition. Rejection claims `PENDING` — and,
since #2627, the exact FLAVOUR of `PENDING` it was authorised against, because a
released request is `PENDING` too. An unconfirmed rejection guards on
`reviewedAt: null`, a confirmed reject-after-release on `reviewedAt: { not: null }`,
and the two shapes partition `PENDING` exactly. The Full-Admin gate and the
confirmation that separate those two cases are evaluated against the route's
opening read, which is not the serialised point, so putting the marker in the
guard is what stops a release committing in that window from silently converting
an ordinary rejection into an unwarned reject-after-release over
already-committed cancellations. An
approval with future bookings to cancel first claims
`PENDING -> APPROVAL_IN_PROGRESS`, before the first cancellation commits, and
finalises only from that claim inside the privacy anonymisation transaction; an
approval with nothing to cancel takes no claim and finalises `PENDING ->
APPROVED` in that same transaction, because it committed nothing ahead of it
(#2627). A Full Admin release performs `APPROVAL_IN_PROGRESS -> PENDING`.
PostgreSQL serialises contenders on the request row, so the loser returns 409 and
sends no contradictory email: a release arriving while a finalisation is
committing blocks on that row's write lock and then matches zero rows, and a
release that commits first makes the finalisation match zero rows and roll its
whole anonymisation transaction back. If a later approval mutation fails, the
claim and anonymisation roll back together to whichever status the approval
started from. Booking cancellations committed before the approval transaction
remain truthful partial cleanup and are reported as such if a concurrent
rejection or release won. A finalisation that loses its guard to a release lands
on `PENDING`, which is reported as exactly that (`DELETION_REQUEST_APPROVAL_RELEASED`)
rather than as an unconfirmable final state.

The release is the one transition that additionally takes the request row
`FOR UPDATE`, and it must be handed a transaction client. It nulls the claim's own
attribution, so its audit entry is the only surviving record of who held the
claim — and that holder has to be read at the same serialised point as the
mutation, or an ABA interleaving (a claim released and re-taken between the read
and the write) records an admin whose claim was never displaced. So the release
takes the row lock, reads the previous holder and note through the Prisma model
under it ("Lock raw, read typed" above), performs the guarded transition, and the
route writes the audit row with the awaited `createAuditLog` inside that same
transaction: the record and the transition commit or roll back together. The
guarded `updateMany` is retained under the lock, so a caller that forgets the
transaction still fails closed instead of reporting a release that did not happen.
The transition also stamps `reviewedAt` on the now-`PENDING` row which — with no
`reviewedBy` — is the durable marker that this request was re-opened after an
approval had started; `docs/DOMAIN_INVARIANTS.md` covers what the queue, the
reject dialog and the reject route each do with it, and the guard above is what
makes it binding rather than advisory.

Because that lock is the release's first statement and the finalisation
legitimately holds the same row from its claim to its commit, this is the one
transaction here designed to WAIT. It therefore carries explicit
`maxWait` 10s / `timeout` 15s (longer than the finalisation's own default 5s
budget, so a release loses on the guard rather than on the clock) and the route
maps P2028/P2034 to a 503 `DELETION_REQUEST_RELEASE_CONTENDED` retry-later, the
same convention as the site-style/club-theme writer recorded earlier in this
document. See the "Deletion-request approval release" entry under "Narrow row- and
table-lock protocols" for the full lock order and counterpart analysis.

After Xero returns a newly created contact, the operation is durably marked
`provider_contact_created_local_link_pending` before the local link transaction.
That marker remains authoritative recovery proof while `RUNNING` and after the
stale-operation reset changes it to `FAILED`; resetting a row must not erase a
known provider-created contact. If both attempts to record that proof fail, the
exact unmarked `RUNNING` reservation remains an ambiguous create-in-progress
fence. A stale reset preserves that uncertainty as exact `FAILED` +
`ORPHANED_STALE_RUNNING`, without claiming that Xero created anything. Both
states suppress another Create and block member merge. They clear only after the
member is linked, the operation succeeds, or an operator explicitly resolves it;
a terminal non-provider failure clears the ambiguous state. A failed local link
also remains a blocker with the strict `FAILED` + local-link phase +
`providerContactCreated: true` proof. Matched-existing contacts and unrelated
failed or completed operations do not block.

#### Merge's re-read, guard matrix and transaction window

Inside the locks the merge re-reads both members, re-runs the full guard matrix,
and re-verifies the HMAC preview token (which bakes in both `updatedAt` values)
before any write, so a stale preview or a concurrent edit fails with a 409
instead of merging against changed state. A concurrent edit that lands *after*
that check, from a writer outside the lock family, is caught by the second
derivation described under "Member photo writer" above and 409s the same way
(#2243) — so the sentence holds end to end, not just at the transaction's
opening. There are **no Xero API calls** in or
after the transaction — the loser's Xero teardown is DB-only (deactivate
contact-identity `XeroObjectLink` rows and re-point the active
`ENTRANCE_FEE_INVOICE` link to the master); the loser's Xero contact is left for
manual clean-up.

The merge transaction runs with an extended interactive-transaction window
(`timeout: 120s`, `maxWait: 10s`): re-pointing 70+ relations takes hundreds of
sequential round-trips on a heavy member, and the dual advisory lock already
serialises every competing lifecycle writer, so the long window cannot admit a
concurrent conflicting write.

#### Merge joins the bed-allocation cohort — lodge BEFORE member, and no global key (#2595)

##### Merge's partner-share prefix: what it holds, where, and why no global key (#2595)

Merge invalidates future partner-shared double-bed placements (see
`INV-CAP-030` in docs/invariants/booking-dates-and-capacity.md: dropping the
duplicate's CONFIRMED partner link leaves the master sharing a double with
somebody it has no partnership with). Repairing that inside the merge
transaction means merge is a bed-allocation writer, so it takes a
**partner-share prefix** — and both *what* is in that prefix and *where* it is
taken are load-bearing:

```
lockAdultMemberHostingPolicySet(tx)                              policy config
  → acquireMemberMergePartnerSharedLodgeLocks(tx, [master, loser])
        = acquireLodgeCapacityLock per affected lodge, sorted     per-lodge
          (affected = the lodges of their future bed allocations
           UNION the lodges of EVERY booking they hold a guest
           row on — no date filter, no status filter, #2672)
        = NO pg_advisory_xact_lock(1)                             deliberately
  → member-lifecycle:<master> / member-lifecycle:<loser>, sorted  member
  → pre-derive every prospective parent/partner participant
  → member-partner-link:<each participant>, sorted               member links
        (#2595 — the sweep READS confirmed links to decide which
        shared doubles it deletes; #3271 — the merge re-reads the
        complete participant/topology set under these locks; same
        relative position as the reviewed move's own
        lifecycle→partner-link pair)
  → MemberParentPartnerExclusion:<each prospective pair>, C order pair rows
        (#3271 — no-op UPSERT locks existing and absent canonical pairs;
        complete this layer before the authoritative topology re-read)
  → steps 1-3, inside the attempt savepoint, before the moves:
        try-lock any lodge the opening prefix missed. The first attempt
        does not adopt the returned ids; a retry does
        (#4876 — a booking that committed while a previous attempt was
        rolled back; a miss 409s and does not wait. A lodge the opening
        prefix never locked is still #2672 drift on the first attempt)
        then null self-cycles, resolve collisions, applyMoves
             (at the Booking.member arm, the captured loser bookings are
              one sorted `FOR NO KEY UPDATE SKIP LOCKED` inside this attempt;
              a shortfall rolls the attempt back and waits for that one
              booking while holding no rows, #4860)
        then the `BookingCreateRequest` collisions (ALP-1093)
  → master/loser/ancillary `Member … FOR UPDATE`, all at once:     member rows
        sorted SKIP LOCKED attempts in a savepoint, waiting for one
        skipped row at a time while holding none (#4855, 10s, T6)
  → under-lock hosting re-plan
  → residual-reference refusal: any row still naming the loser 409s
        (#4855, member-merge-residual-references.ts)
  → sorted hosting-coverage-owner                                  last
  → contact-create proof re-check + late owner/actor queue sweeps
  → Payment rows naming the loser, sorted, FOR NO KEY UPDATE NOWAIT
        (#4823 — then the attribution move; a held row refuses
        the merge. See "Member merge never waits for a Payment row")
  → step 3b: sweepUnbackedFutureSharedDoublesWithLocksHeld
             (handed the locked lodge set. MUST stay below the
              `Member … FOR UPDATE` line above: it first re-derives
              the guest-row lodges under that row lock — where the
              FK's FOR KEY SHARE cannot commit against it, so the
              set is frozen — and 409s if the prefix no longer
              covers them. Moved above it, that check degrades from
              a fence to an observation. Then 409s per candidate
              row outside the set, #2672)
  → steps 4-8: Xero teardown, field merge, audit, enqueue, delete
```

That is the #2597 order with **two** tiers inserted, both before any read that
decides a write: the per-lodge prefix at the very top, and the
`member-partner-link:` pair immediately after the member-lifecycle pair. Nothing
already in the sequence moved, and no new key is taken late. (The composed order
at "Member merge — dual member-lifecycle lock" above lists both; this diagram
and the sentence under it used to name only the lodge tier, which made one
section of this document contradict another and itself.)

**Why the lodge tier is at the top.** It MUST be taken before the
member-lifecycle pair, never after. Merge's own lock set was member-scoped and
took no lodge key before this, so bolting the sweep on at the point of use —
after the relation moves, with the member-lifecycle keys already held — would
acquire a lodge key *after* a member key and invert the fixed
**global → lodge → member** order this document opens with, against every
ordinary bed-allocation writer that takes global → lodge and then reaches a
member tier. That is a deadlock, not a style point. The same reason forces the
lodge set to be **derived** before the relation moves: the helper reads the two
members' own future allocations and guest rows, so it has to run while both
identities still name their rows.

**Why merge takes no global cohort key.** An advisory xact lock is released only
at COMMIT and merge runs with `timeout: 120s`, so a merge holding `lock(1)` would
exclude every cancel/capture/settle/refund and every bed-allocation writer in the
club for its whole window. Those writers open their own interactive transaction
and *then* block, on Prisma's default 5-second budget, so they are **rejected with
`P2028`, not merely queued**. Measured on the disposable harness, a merge held the
key ~0.9-1.4s on a five-member fixture on a quiet machine and 10-60s on a loaded
one; hosted CI sat at the loaded end. The #1756 partner-share callers (link
dissolve, deactivation, ADULT→minor correction, seasonal reassignment, bulk
update, account-deletion approval) are all short transactions and keep the global
key through `acquireFuturePartnerSharedAllocationLocks`. Merge is the one caller
long enough for it to matter, so it has its own narrower helper.

##### Merge's guest-row derivation, and why the date filter is gone (#2672)

**What pays for dropping it: the guest-row derivation.** With no global key, the
only thing serialising the sweep against the bed-allocation writers is the
per-lodge capacity key, so the derived lodge set has to cover every lodge a
placement could *land* in, not just the lodges where a bed is already allocated.
It is the union of two reads:

- the lodges of the two members' future `BedAllocation` rows (each row's own
  `room.lodgeId`, so a legacy row that has drifted out of its booking's lodge
  partition is still covered), and
- the lodges of **every booking either member holds a guest row on**
  (`BookingGuest.memberId IN (master, loser)` and nothing else). No date filter,
  no status filter: booking-status transitions serialise on the global key that
  merge no longer holds, and the stay columns are rewritten by writers merge
  cannot exclude, so narrowing on either would be narrowing on state a racing
  writer can change.

A future placement implies a guest row **in the same lodge**, because a
`BedAllocation` exists only for a `BookingGuest` (FK-constrained), every
allocating writer picks its room from that booking's own lodge
(`roomsForBooking`/`roomsAtLodge`, plus the explicit "Bed belongs to a different
lodge than the booking" refusal on the manual paths and the reviewed move's
`LODGE_MISMATCH`), both `Booking.lodgeId` and `LodgeRoom.lodgeId` are NOT NULL,
and no writer ever updates `Booking.lodgeId`.

**Why the date filter is gone (#2672).** That second read used to ask for FUTURE
guest-nights only — `BookingGuest.stayEnd >= today` OR any
`BookingGuestNight.stayDate >= today` — and the completeness argument written
around it enumerated `Booking.lodgeId` immutability, FK-constrainedness and NOT
NULL columns. All true; none of them about the columns being filtered on. Every
one of those is **mutable**, and the writers that move them hold `lock(1)` plus
their own booking's lodge key and **no** `member-lifecycle:` or
`member-partner-link:` key — the only keys merge still holds:

- `modifyBookingDates` / `adminShiftBookingDates`
  (`booking-date-modification-service.ts`) under `adminOverride`, whose stated
  purpose includes shifting a **fully-past** booking's dates; and
- `modifyBookingBatch` through `buildInProgressGuestRangePlan`
  (`booking-edit-guest-ranges.ts`), which needs **no override and no admin
  role** — extending an in-progress booking's check-out widens every remaining
  guest's `stayEnd` to the new check-out, including a partial-stay guest whose
  own nights had already ended.

Both then call `reconcileBedAllocationsForBookingWithLodgeLockHeld`, which
auto-allocates on the newly-future nights. So a booking at lodge Y holding only
PAST guest-nights when the set was derived was invisible to both reads and could
acquire future ones mid-merge, in a lodge merge held no key for. `Booking.lodgeId`
being immutable never helped: the lodge does not move, the **nights** do.

##### Merge's derivation against real PostgreSQL, and what it costs

**What was actually demonstrated against real PostgreSQL, and what was not.** Be
exact here, because an earlier draft of this section claimed more than the
evidence supports. What reproduces, reliably, on the pre-#2672 derivation: with a
merge running and holding its derived prefix, a real `adminShiftBookingDates`
translates a fully-past booking at lodge Y onto a future night **with zero
waiters on lodge Y's capacity key**, and commits. The merge simply never held
that key. That is the defect, and it is now the regression test
(`member-merge-shared-double-races.realdb.test.ts`, "takes the capacity key of a
lodge known only from a guest row whose stay is entirely in the past" and "fences
the admin date shift that used to walk a past stay into an unlocked lodge").

What did **not** reproduce is the *last* step of the four-step interleaving —
the hand-placed second occupant committing inside merge's own read-to-commit
window, leaving a surviving unbacked shared double. It was driven end to end,
with the merge parked deterministically inside the sweep (a row lock on the
allocation the sweep is about to delete, so the candidate read has provably
already happened), and the hand placement never got in. `manuallyAllocateBed`
takes `pg_advisory_xact_lock(1)` as its **first** statement, and in this
interleaving that key is already held — by the date writer's own partner-share
reconcile, which took the global key and is itself queued on a lodge key the
merge holds. Postgres' `log_lock_waits` names all three: the merge waiting on the
sweep's row (the test's park, not a production wait), the date writer's reconcile
holding `[0,1]` and waiting 114s on the merge's lodge key, and the hand placement
waiting 114s on `[0,1]` behind it. A
three-party convoy, no cycle, and the escape is fenced by the global key it does
not itself take.

So the honest statement of the pre-fix residual is **narrower than #2641's own
residual note claimed**: the lodge-coverage gap is real and reproducible, but the
step that would turn it into an unbacked shared double is transitively fenced by
`lock(1)` for as long as a guest-date writer is the thing that opened the gap.
The fix below is justified by the coverage gap being real and by refusing rather
than by a demonstrated surviving share, and nothing here claims otherwise.

Filtering on the guest ROW instead of the guest's DATES removes the class: no
date write can make a guest row stop being a guest row at that lodge.

**What it costs, at the size it actually is.** A member who has ever held a
guest row at every lodge makes merge take **every** lodge's capacity key,
bounded by the club's lodge count rather than by the member's booking history.
For the merge's whole 120s budget, every booking create, confirm, payment
capture, cancel-with-reconcile, board place/move/remove and admin date shift at
a held lodge queues on a key merge holds, on its own 5-second Prisma budget, and
is **rejected with `P2028` having written nothing** — not merely delayed.

How much that costs depends entirely on the deployment's lodge count, and
**this is a per-deployment fact, not a property of the software** — this
repository is a template each club deploys. An earlier revision of this
paragraph reasoned from `docs/multi-lodge/README.md`'s claim that the club ran
**two** lodges and concluded the bound "is the whole club". That claim was
stale. Measured against the live Tokoroa database on 10 Aug 2026 (#2731,
read-only aggregate counts):

| Measure | Value |
|---|---|
| Lodges (total / active) | 1 / 1 |
| Members holding a guest row | 91 of 431 |
| Members holding guest rows at more than one lodge | **0** |
| Member merges ever run | **0** |

On a single-lodge deployment any lodge-scoped lock is club-wide by definition,
so the distinction this section reasons about does not exist there — and the
window has never opened, because no merge has ever run. #2731 records that as an
accepted, quantified risk rather than a defect. **On a genuinely multi-lodge
deployment the worst case above is the right reading**, and that is when the
cheapest mitigation — classifying `P2028` as contention and telling the operator
to retry, as `waitlist-return-contract.ts` and `deletion-request-decision.ts`
already do — earns its keep.

What dropping `lock(1)` still buys is real but **narrower than it sounds**: the
writers it protects are the ones that take the global key and **no** lodge key —
the settlement/cancel claim transactions — because #2593 already made the
allocation-participating confirmed-create and cancellation paths compose
global → lodge (see the header of `adult-member-hosting-coverage-lock.ts`), so
most capacity writers take a lodge key and stall either way. The resulting shape
is the convoy described at the foot of this section, **measured** at ~114s waits.

The distribution above was measured on 10 Aug 2026 and is recorded on #2731.
Re-run these queries against a representative database when a deployment adds a
second lodge, or when merges stop being a rare deliberate action — those are the
two conditions that reopen the question. Run them read-only; aggregate counts
are all that is needed, and no row data or database copy is required:

```sql
SELECT count(*) FROM "Lodge";

SELECT lodges, count(*)
FROM (
  SELECT bg."memberId", count(DISTINCT b."lodgeId") AS lodges
  FROM "BookingGuest" bg
  JOIN "Booking" b ON b.id = bg."bookingId"
  WHERE bg."memberId" IS NOT NULL
  GROUP BY 1
) t
GROUP BY 1
ORDER BY 1;
```

##### Merge's rejected alternative, and its two checks

**The alternative that was rejected** was giving the three
guest-date writers a `member-lifecycle:` tier of their own for the members whose
dates they move. It is order-safe on paper (they already take `lock(1)` → lodge,
so → member is the documented order) and it would close the gap at the source
rather than by over-locking — but it puts a member-family key on a Critical money
path, so every date change would contend with every archive, delete and merge,
and it needs its own deadlock pass across three writers instead of none. Widening
one read in one function was the smaller blast radius for the same outcome.

**And the set cannot GROW behind the merge's back either.** Dropping the date
filter fixes what the set contains at derivation time; it says nothing about a
guest row *inserted* at a lodge these members had never booked, between the
derivation at the top of the merge and the sweep. Step 3b closes that positively
rather than by argument: it **re-derives the same guest-row lodge set** and 409s
if the prefix does not cover it — and it does so *after* merge holds its
`Member … FOR UPDATE` rows
(`withMemberMergeParticipantRows`). `BookingGuest.memberId` is a real
foreign key to `Member`, so PostgreSQL takes `FOR KEY SHARE` on the referenced
member row for every INSERT naming it and every UPDATE re-pointing onto it, and
`FOR KEY SHARE` conflicts with `FOR UPDATE`. Once merge holds both member rows
`FOR UPDATE`, no such write can commit until merge does: once merge holds its
participant rows, every FK write naming one of those members waits behind the
tail of the merge (`adult-member-hosting-queue-participants.ts`). So the
re-derived set is **frozen for the remainder of the transaction**, and passing
the subset check is a statement about the future rather than about that instant.

**Two checks, deliberately, answering different questions.**
`acquireMemberMergePartnerSharedLodgeLocks` returns the exact lodge ids it locked
and step 3b is handed them:

- the **coverage** check runs first, before any candidate is read and whether or
  not the sweep would find anything to remove, because the hazard is a lodge that
  holds no shared double *yet*; and
- the **per-candidate** check runs second, on each row's own `room.lodgeId`,
  because a legacy allocation whose room has drifted out of its booking's lodge
  partition is invisible to a derivation that reasons from guest rows.

Either raises `UnlockedPartnerShareLodgeError`, which merge maps to a 409
(`partner_share_lodge_drift`, audited as a refused merge) with **nothing
written** — never a bed-inventory write in a lodge this transaction did not
serialise against. What the admin sees is "A lodge booking for one of these
members changed while the merge was running. Nothing was merged — please try
again."; the retry derives the wider set and succeeds. The residual cost of the
owner decision is therefore a rare, safe, retryable refusal, in place of a
guaranteed club-wide stall on every merge.

##### Merge's deadlock analysis for its edge set (#2672)

**Deadlock analysis, re-done for the new edge set.** The edges merge contributes
are now **three**: `adult-member-hosting-policy-set` → per-lodge capacity,
per-lodge capacity → `member-lifecycle`, and `member-lifecycle` →
`member-partner-link`. All three already exist elsewhere in the same direction,
and no reverse edge exists anywhere in the tree:

- `policy-set → lodge` is also configuration transfer's order
  (`config-transfer/apply.ts`: config-import singleton → minimum-stay set →
  hosting set → affected lodge ids, sorted). No transaction anywhere takes a
  lodge key, or the global key, and then the policy-set key: the enforcement
  sites *read* the policy under a global or lodge lock and never take its key,
  live policy CRUD takes only that key, queued incident reconciliation takes it
  first, and the queue drain uses the fail-fast `tryLock` while holding nothing.
- `lodge → member-lifecycle` is the order every partner-share caller and the
  reviewed bed-allocation move already use. No transaction waits for a lodge
  key while it holds a member-lifecycle key, or the global key. The one later
  acquisition is inside each merge attempt: `tryAcquireLodgeCapacityLock` on a
  lodge the opening prefix missed, inside the attempt savepoint, before the
  moves. A miss does not wait — it is `partner_share_lodge_drift` — so the
  reverse is never a wait. The first attempt does not add those ids to the
  coverage set (#2672); a retry does. The operator's retry of the whole merge
  takes the wider set at the top, in order.
- `member-lifecycle → member-partner-link` is the reviewed bed-allocation move's
  own order (`bed-allocation-move.ts`), so merge adds a second HOLDER of an
  existing edge rather than a new edge. The reverse cannot exist: no holder of a
  `member-partner-link:` key goes on to wait for a lodge, global or
  member-lifecycle key that merge might hold. A partner claim waits for rows
  (group, membership, token and `Member`) while it holds that key (ALP-1253), and a merge
  takes no row before its partner keys, so a merge waiting for the claim holds
  none of them. The full justification for taking this tier — the
  per-side CONFIRMED partial uniques, and the *validating* confirm that was
  serialised by nothing before #2595 — is at "Member merge — dual
  member-lifecycle lock" above and at "The counterparts' member rows are not
  locked" below.
- Every multi-key acquisition inside a family is sorted — lodge ids,
  member-lifecycle ids and member-partner-link ids here — so two merges, or a
  merge and any lodge writer, cannot hold each other's next key in any family.
- The edge that DISAPPEARS is `policy-set → lock(1)`. Merge is no longer a holder
  of the global key at all, so the bed-allocation and money writers that take
  `lock(1)` and then a lodge key can never queue behind a merge on the global
  key. They can still queue behind it on a lodge key it holds, while themselves
  holding `lock(1)`; that is a convoy, not a cycle, because merge never waits for
  the global key.

**Re-done again for #2672, against the edge set `main` carries today** — which
now also includes #2636's `DeletionRequest` row lock and this section's own
lodge-only prefix. Widening the derivation and adding the coverage re-derivation
introduce **no new edge at all**, and the derivation is worth stating rather than
asserting:

- **No new key.** The wider derivation takes the *same* family (per-lodge
  capacity) at the *same* point in the order; only the cardinality of the set
  changes. Acquisition inside the family is still sorted, and a cycle inside one
  totally-ordered family is impossible however many members of it a transaction
  takes: a sorted acquirer never requests a key below one it already holds.
- **The coverage re-derivation waits on nothing.** It is a plain MVCC
  `SELECT … FROM "BookingGuest"` with no `FOR` clause, issued under locks merge
  already holds. A read that cannot block cannot be an edge in a wait-for graph.
- **`lodge → Member`-row is not inverted by it.** Merge takes every lodge key at
  the top and the sorted `Member … FOR UPDATE` much later, so when merge is
  holding member rows it is not waiting for any lodge key. A concurrent
  booking-create or guest-add holds `lock(1)` + its lodge key and then blocks on
  the FK's `FOR KEY SHARE` against merge's `FOR UPDATE` — one direction only.
  Widening merge's lodge set changes only *where* that writer stops: at one of
  merge's lodge keys instead of at the member row. Both are convoys bounded by
  the waiter's own budget, ending in `P2028` with nothing written.
- **Against #2636/#2627's `DeletionRequest` row lock.** Merge takes no
  `DeletionRequest` row at any point, and the release path
  (`releaseDeletionRequestApprovalClaim`) takes that row plus an `AuditLog`
  insert and **no** lodge, global or member-lifecycle key — so neither can be
  waiting on anything the other holds. The deletion-approval *finalisation* does
  share two of merge's tiers, but in the same direction merge uses (lodge →
  member-lifecycle → `DeletionRequest` row → `Member` row) and, like merge, it
  finishes the lodge family before reaching a member tier. Two transactions that
  both complete family *n* before entering family *n+1* cannot hold each other's
  next key.
- **Against the #1756 partner-share callers.** They take `lock(1)` first and then
  their own sorted lodge set. A wider merge set makes it likelier that such a
  caller blocks on a lodge key merge holds *while holding `lock(1)`* — the
  club-wide convoy described below, unchanged in kind and bounded by that
  caller's own budget. It is still not a cycle, for the same single reason it
  never was: merge waits for the global key nowhere, so the wait graph
  terminates.
- **That convoy was observed, not just reasoned about (#2672).** Driving the
  interleaving under `log_lock_waits` produced exactly the predicted three-party
  chain and no cycle: the merge holding its lodge keys; the guest-date writer's
  partner-share reconcile holding `lock(1)` and waiting ~114s on one of merge's
  lodge keys; and an admin hand placement waiting ~114s on `lock(1)` behind it.
  Every waiter is bounded by its own transaction budget and expires with `P2028`
  having written nothing. Merge is a **sink** in that graph — it waits on no key
  either of them holds — which is the property the whole design rests on.

##### Merge's tests, its double-bed sweep, and two consequences

`member-merge-execute.test.ts` pins that `executeMemberMerge` issues no
`pg_advisory_xact_lock(1)` at all, and
`member-merge-shared-double-races.realdb.test.ts` proves the same thing against
real PostgreSQL by running a whole merge while another session holds `lock(1)`,
plus the converse — that the merge still queues on the affected lodge key, on the
key of a lodge known only from a future guest-night, and (#2672) on the key of a
lodge known only from a guest row whose stay is entirely in the **past**. The
same suite drives the writer that filter used to let through: a real
`adminShiftBookingDates` moving a fully-past booking forward mid-merge now queues
on that lodge's capacity key, where before it committed with no waiter at all.
It does **not** claim the full four-step escape ever completed — see "What was
actually demonstrated against real PostgreSQL, and what was not" above.

The sweep itself is `sweepUnbackedFutureSharedDoublesWithLocksHeld`, run as merge
step 3b — after `applyMoves` (the guest rows now name the master) and after step
2's `resolvePartnerLinks` (the surviving partnerships are final), before the Xero
teardown. Inside that window it sits after the #2597 participant `FOR UPDATE`
set, the under-lock re-plan and the coverage-owner keys, so it acquires nothing
and runs only once every drift refusal has passed: no bed-night is judged against
a state the merge is about to 409 on. Sitting after the participant `FOR UPDATE`
is what makes its own coverage re-derivation a fence rather than a second look —
see "And the set cannot GROW behind the merge's back either" above. Its candidate
rows are re-read under the locks; the removed rows are returned so the admin
alert can be sent AFTER commit, alongside `settleHostingCoverageAfterCommit`.

Two consequences worth stating plainly, because neither is obvious from the code:

- **A same-lodge bed-allocation writer queued behind a merge may still be
  rejected rather than served.** Dropping the global key removes the club-wide
  stall, not the per-lodge one: merge holds each affected lodge's capacity key
  until it commits, and the writers that block on it run on the default 5-second
  budget. If the merge outlives that budget the waiter is rejected with `P2028`
  having written nothing, and has to be retried. It is fail-safe — a rejected
  transaction rolls back whole, so nothing partial and nothing invariant-breaking
  is ever committed.

  **Do not read that as "the club-wide queue is gone".** Every cohort writer
  takes `lock(1)` FIRST and its lodge key second (the fixed order above), so a
  cohort writer that arrives at one of the merge's lodges blocks on the lodge key
  *while holding the global key*, and the rest of the club queues behind it for
  the length of that wait. The reviewed move
  (`bed-allocation-move.ts`, `{ maxWait: 10_000, timeout: 30_000 }`) and the
  range writer carry the longest such budgets. What the design actually buys is a
  change of shape, and it is still a large win: a **120s direct** hold by the
  merge becomes **transitive bursts bounded by each waiter's own budget** (5s by
  default, 30s for the two explicit ones), each ending in a `P2028` rollback
  rather than in a stall of the merge's own length. It is a convoy, never a cycle
  — merge waits on no global key, so the wait graph always terminates.
  `member-merge-shared-double-races.realdb.test.ts` asserts exactly that
  contract ("THE SAME-LODGE WRITER QUEUED BEHIND A MERGE") for the arms where the
  writer is queued *behind* the merge, and asserts strict must-commit for the arms
  where the writer is queued *first* — those never wait on the merge at all.
- **The counterparts' member rows are not locked; their LINKS to the merged
  members are.** Merge locks the master and the loser, never the ex-partner P or
  the kept partner Q whose eligibility the sweep reads. What it does hold is
  `member-partner-link:{master, loser}` — and that is the tier that matters,
  because `mayShareDoubleBedWith` looks up **only the canonical pair** for each
  bed-night (`double-bed-sharing.ts`: `OR: candidates.map(canonicalPartnerPair)`).
  Every occupant pair the sweep judges has the master (or, before `applyMoves`,
  the loser) on one side, and every writer of an X↔master link takes the master's
  key, so no link write that could change a verdict can interleave with the
  sweep. This closes a real hole: the partner-link service takes **no** lodge or
  global key (it writes no bed rows), so before #2595 took this tier a concurrent
  *validating* confirm was serialised by nothing at all, and — because the
  CONFIRMED partial uniques are per side — could leave the master with two
  confirmed partners and the sweep keeping a share the invariant forbids.

  The remaining unlocked reads are the counterpart's own `Member.ageTier` and
  `Member.active`. Every event that INVALIDATES a share through those columns —
  deactivation, an ADULT→minor correction, a seasonal reassignment, a link
  dissolve — runs the #1756 sweep behind the same per-lodge capacity keys, and a
  counterpart the sweep judges necessarily holds an allocation on the contested
  bed, hence in a lodge merge has locked; so it either commits before this merge
  (and the sweep sees its result) or waits until after it (and sweeps whatever
  the merge left). An event that VALIDATES a share through those columns (a
  reactivation, a minor→ADULT correction) takes no lodge key, so it can commit
  between the sweep's read and merge's commit — and the sweep then removes a
  second-occupant row that has just become legitimate. That is the fail-safe
  direction, not a data defect: the guest returns to the board's
  awaiting-allocation queue, the primary keeps the bed, capacity is unchanged,
  and the removal is audited on both bookings and alerted to officers.

  Finally, `mayShareDoubleBedWith` reads only
  `Member.ageTier`, `Member.active` and CONFIRMED links; the merge's own step-5
  field patch touches none of those three
  (`FILL_IF_BLANK_FIELDS`/`GROUP_FILL_SPECS` carry no `ageTier` or `active`, and
  `mergeMemberFields` is a closed enumeration that can emit no other column),
  which is why judging the bed-nights at step 3b gives the same answer as judging
  them after the field merge.

#### Member merge never waits for a Payment row (#4823)

Merge moves one Payment column: `Payment.manuallyMarkedPaidByMemberId`, the
officer who recorded a cash settlement. Before #4823 the generic pass moved it
after the booking moves and waited for each row. Merge takes no `lock(1)`, so
that order could deadlock: merge held a booking row and waited for its Payment
row, while a `lock(1)` writer that takes the Payment row first held it and
waited for the booking row.

The `lock(1)` writers take a booking's two rows in both orders:

| Order | Writers |
| --- | --- |
| Payment → booking | a card settle (W1: its PAID claim and R01's owner read), the back-post. A manual settle takes the booking row first since #4840 |
| booking → Payment | the edit doors (after their lodge key), an edit review (by hand too, before its cap, ALP-1004), an approved appeal (its `release_claim`, #5191, retired by ALP-921), a dispute-loss hand-back's Dismiss, Reduce and reopen (#5197), any other journal hand-back's reopen (#5480) |

Two `lock(1)` holders never interleave, so neither order is a defect between
them. Merge is not a `lock(1)` holder, so neither fixed place for the Payment
rows is safe for merge. Moving them before the booking moves, the settle's
order, would only change which writer deadlocks. Merge would hold the Payment
row and wait for the booking row an edit door holds, while the door waited for
that Payment row. Merge's lodge prefix fences the settle and the doors only
where the booking's lodge is in it. A booking merge holds through an actor
column (the duplicate made it, or overrode its capacity) can be at a lodge
neither member has a guest row in. An approved appeal never meets merge on one
of these rows: it refuses a cash-settled payment before its transaction opens.
Taking `lock(1)` is ruled out by "Why merge takes no global cohort key" above.

So merge never waits for a Payment row
(`src/lib/member-merge-payment-attribution.ts`):

- The spec table marks the relation `movedLast`, and the generic move pass
  skips it on that field. The module reads its key and column from that one
  spec and refuses to load if another relation, or another model, carries the
  flag. Merge moves it last, after the sorted `Member … FOR UPDATE` set and the
  late queue sweeps.
- One statement locks every Payment row naming the duplicate:
  `SELECT 1 … ORDER BY "id" FOR NO KEY UPDATE NOWAIT`. If any row is held, the
  merge refuses with a 409 (`merge_payment_row_busy`), writes nothing, and the
  refusal is audited. The operator retries. A lock nobody waits for cannot be
  part of a wait-for cycle, so the order of the two families no longer matters.
- Under the Member rows the set cannot grow. Naming the duplicate on a Payment
  row is an FK write, which needs `FOR KEY SHARE` on the duplicate's Member row.
  So the lock covers every row the update changes, and the duplicate's
  `onDelete: SetNull` finds no Payment row to update at the delete.
- Being last, merge holds the Payment rows across the fewest later waits.

No advisory key is added, and no writer's own order changes. Nothing else in
merge locks a Payment row: its other moves update no Payment column, and D4's
`postMemberMergeTransfer` posts no successor. Proved against real
PostgreSQL by `member-merge-payment-row-races.realdb.test.ts`: a card settle
holding its Payment row makes the merge refuse at once, and the settle then
commits. A merge holding the row makes the settle wait, and both commit. The
edit doors' order, through their own lock helpers, holding the booking row
before its Payment row makes the merge wait, and both commit; a merge holding
both makes it wait. The settle-first race deadlocks under the old placement,
and the door-first race under the Payment-before-booking placement (both
probed). The suite runs in a required PostgreSQL shard, held there by
`race-protocol-ci-job.test.ts`, as the #2672 merge races are. Pinned by
position in `adult-member-hosting-coverage-lock.test.ts` and by shape in
`member-merge-execute.test.ts`.

Reconciled against the merged PRs that last changed member merge or these
writers: #4820 (M4c refunds: the appeal's booking-row-first order, W1's
capture-return read), #4791 (M4b receipts), #4776 (the engine's Payment lock),
#4729 and #4636 (member merge, D4's transfer), #4792, #4761, #4754, #4749 and
#4750.

#### A booking writer takes the booking row before a Member key share (#4840)

Any write that names a member through a foreign key takes `FOR KEY SHARE` on
that Member row. Merge holds booking rows from its relation moves on, then takes
its sorted `Member … FOR UPDATE`. So a writer that takes a Member key share
first and a booking row after can wait on merge while merge waits on it. The
order every booking writer and merge share is **booking row, then Member key
share**. The edit doors take their booking row right after their lodge key,
and the journal adapter takes it before it reads the owner.

Two writers did not, and #4840 changed both. The manual settle wrote the officer onto the Payment row
(`manuallyMarkedPaidByMemberId`) before its PAID claim took the booking row. When
the officer was the duplicate or the survivor of a running merge, and the
booking named the duplicate at a lodge outside merge's lodge prefix, PostgreSQL
broke the cycle by aborting one side (`40P01`). Since #4840 the settle takes the
booking row (`lockBookingRowForOwnerRead`) right after its lodge key, so its
order is `lock(1)` → lodge → booking row → member-credit → Payment → Member key
share → PAID claim. The Stripe path writes no Member FK before its claim and is
unchanged. The reversal updates the booking before it writes its audit row.

An edit review's closure took its booking row straight after its claim
(#4627), to stay ahead of its credit writes. But the claim itself writes
`completedByMemberId`, the officer, so the officer's key share came first. The
closure takes `lock(1)` and no lodge key, so merge's lodge prefix never fenced
it. It now takes the booking row (`lockBookingRowForOwnerRead`) right after
`lock(1)`, keyed from its first read of the task's kind and booking id (both
written once), and before the full re-read. So the booking owner that names the
credit recipient is read under the lock, and the claim and every credit write
come after it. The
other task kinds take no booking row after their claim: their routes touch the
Payment row, a group child's Payment row, ledger lines (an FK `KEY SHARE` on the
booking, which merge's `NO KEY UPDATE` does not conflict with) and plain debtor
reads.

A locked-period change-request approval (#4845,
`approveAndExecuteLockedPeriodChangeRequest`) took `lock(1)` and the lodge key,
then claimed the request before the canonical `modifyBookingBatch` updated the
booking. The claim names the officer (`reviewedByMemberId`, a Member key share)
and holds the request row, which merge re-points (`requestedBy`) after its
booking moves and before its `Member … FOR UPDATE`. With the booking outside
merge's lodge prefix that left two cycles: the officer is the duplicate, or the
duplicate owns the booking and made the request. No merge guard refuses a
pending change request (`countPendingLifecycleOrFamily` counts lifecycle,
family-join and deletion requests), so the second is reachable without any
officer being merged. The approval now takes the booking row
(`lockBookingRowForOwnerRead`, imported from `src/lib/booking-row-lock.ts`, which
the journal's doors re-export, so its approval names no journal module) right after its
lodge key, keyed from its pre-lock read of the request's booking id (written
once), before its role check and claim. The queue's acknowledge-only decision
(`PUT /api/admin/booking-change-requests/[id]`) is one autocommit `updateMany`
that touches no booking row, so it never holds the request row while waiting.
A policy-exception approval on an existing booking (#4853,
`approveAndExecutePolicyExceptionRequest` with the modification store) had the
same shape and takes the same fix: its store's pre-read returns the request's
booking id and the engine locks that row right after the lodge key. A
new-booking request has no booking row until the approval creates it, so its
order is unchanged.

An officer's approval of a held booking request (#4857,
`approveBookingRequest`) took `lock(1)` and the hold's lodge key, then claimed
the request and swapped the held party in place before it updated the held
booking. The swap writes each guest's member link, so a guest newly linked to a
member takes a key share on that Member row. The hold names the officer who
quoted it (`createdById`), so merge holds its row when that officer is the
duplicate, and merge's `Member … FOR UPDATE` then waited on the linked guest's key
share while the approval waited on the booking. That needs the booking outside
merge's lodge prefix and a guest newly linked to a merge party. The claim alone
names no Member row: `BookingRequest.reviewedByMemberId` is not a foreign key,
and merge re-points `requestedByMemberId` only on member whole-lodge requests,
which `approveMemberWholeLodgeRequest` approves without a hold. The approval now
takes the held booking's row (`lockBookingRowForOwnerRead`) right after its
lodge key, keyed from the pre-transaction read its lodge key came from, before
its locked re-read, claim and guest swap. A booking id never changes, and the
request's held pointer is re-checked under the locks, so a hold swapped since
refuses with a 409 before the claim. A fresh conversion creates its booking and
takes no row. Decline claims in a transaction of its own and releases the hold
afterwards through `cancelBooking`, so it never holds the request row while
waiting on a booking. The school approval claims its held booking straight
after the request, before any guest write, and the requester's quote cancel
writes no Member key share before its booking update, so neither changes.
The approval still takes several Member key shares in no fixed order: the
guest links, then the approving officer through `createdById`. When the
approving officer is the duplicate and the hold is not merge's, that met merge's
sorted `Member … FOR UPDATE` with no booking row involved. That was #4855's
class, not this fix: since #4855 merge never holds a Member row while waiting for
another, so the approval commits and merge refuses with a 409 (see "Merge never
holds a Member row while waiting for another (#4855)" below).

Why not the other fixes:

- **Merge takes its Member rows `FOR UPDATE` before its booking moves.** That
  inverts the shared order. An edit door run by an officer who is the
  survivor would hold the booking row and wait for the Member row, while merge
  held the Member row and waited for the booking row. It would also split
  #2597's one participant set: the ancillary owners are known only
  after the moves, and #2672's coverage re-derivation is a fence only below that
  statement.
- **Merge takes its Member rows `NOWAIT`.** #2623 T6 kept that wait, bounded at
  10s, because ordinary writers hold key shares on these rows all the time. Since
  #4855 merge still waits within that bound, but for one row at a time while
  holding none of the others, which is what #4855 needed and T6 allows.
- **Merge takes `lock(1)`.** Ruled out by "Why merge takes no global cohort key".

If merge wins, the settle or closure waits at the booking row. It then names an
officer the merge deleted, so its FK refuses (`P2003`), nothing is recorded, and
the officer acts again from the surviving record. An approval waiting there
instead finds its officer gone at its fresh role check and writes nothing; one
by an officer who is not a merge party claims the request, now the survivor's,
and executes. A booking-request approval waiting there converts the hold once
merge commits, unless its approving officer was the merged duplicate: its
write then fails on the FK and rolls back. If the writer wins, merge
waits at the booking row and moves the writer's attribution afterwards. When the
writer was a booking-request approval that linked a merge party as a guest at a
lodge outside merge's prefix, that link commits while this attempt is waiting
on the booking row, after the attempt has derived its lodge set, so merge then
refuses with `partner_share_lodge_drift` (#2672), a clean 409 the operator
re-runs. A link that commits while merge is between attempts, holding no
booking row, is re-locked by the next attempt instead.

One cycle was left for the locked-period approval, and it was not new. When the
officer is a merge party that loses, and the booking is outside merge's lodge
prefix and owned by neither merge party, merge never waits at the booking row.
The approval's claim takes the officer's Member key share, and its later Member
key shares (a guest member the change adds, a credit to the booking's owner)
waited on merge's id-ordered `Member … FOR UPDATE`, which in turn waited on the
officer's row, and PostgreSQL aborted one side (`40P01`). #4845 closed only the
cycles that run through the booking row; #4855 closed this one in merge itself
(the next section).

**Member hard-delete follows the same order (#4850).** Deleting a member
(`member-lifecycle-actions.ts`) locked that Member row `FOR UPDATE` first, as its
Xero fence, and only then let `ON DELETE SET NULL` update the booking rows that
name the member as an actor (`createdById`, `adminReviewedById`, `deletedById`,
`capacityOverriddenByMemberId` and the rest). That was Member, then booking, so
hard-deleting an officer mid-settle or mid-closure on a booking that officer made
or reviewed could deadlock; #4844 first accepted it as the rarer case.

The delete now reads the bookings naming the member as an actor (every Booking
relation `MEMBER_MERGE_RELATION_SPECS` lists but the owner, whose FK is Restrict
and whom eligibility refuses), locks them in id order, in chunks below
PostgreSQL's bind-parameter cap (`member-delete-booking-rows.ts`), and only then
takes its fence. That set can
grow until the fence holds, because naming the member on another booking needs
the Member row's key share, which the fence then blocks. So it is read again
under the fence, and a booking that joined it refuses the delete with a 409 and
nothing written, rather than being locked late, Member first. The fence still
comes before eligibility, the review claim and every write, so what it guards is
unchanged: a Xero contact reservation takes the Member row's key share in a short
transaction of its own, and the inbound and backfill writers take the Member row
`FOR UPDATE`. None of them takes a booking row, so the booking rows ahead of the
fence add no edge against them.

If the delete wins, the writer waits at the booking row, then names an officer
the delete removed, and its FK refuses (`P2003`), nothing recorded. If the writer
wins, the delete waits at the booking row, then re-checks eligibility under its
fence: a settle leaves the officer deletable and the delete clears both names; a
closure records a booking modification in the officer's name, so the delete is
refused.

Holding booking rows from the start meets the Payment-first writers (a card
settle, the back-post: Payment row, then booking row) through the delete's
`SET NULL` on `Payment.manuallyMarkedPaidByMemberId`. So, as merge does
(#4823), the delete locks the Payment rows naming the member in one sorted
`FOR NO KEY UPDATE NOWAIT` statement once its fence holds (the set cannot grow
then), and a held row refuses it with a 409 and nothing written. The delete
writes no audit row for a refusal, as before. Its other `SET NULL` actions keep
running inside the delete: no writer is known to take one of those rows
(`ManualRefundTask.completedByMemberId` and the rest) before a booking row it
then waits for.

The three approvals that name their officer in a claim take the booking row
before that claim: the change-request approval (#4845), the policy-exception
approval (#4853) and the held booking-request approval (#4857), all above. So
against the delete's order, as against merge, none waits on a Member row while
holding what the delete needs; the delete's own race suite does not run them,
and this rests on that shared order.

Proved against real PostgreSQL by
`member-merge-officer-settle-races.realdb.test.ts`; for the approvals,
`member-merge-change-request-races.realdb.test.ts`,
`member-merge-policy-exception-races.realdb.test.ts` and
`member-merge-booking-request-races.realdb.test.ts`; and for the delete
`member-delete-officer-races.realdb.test.ts`: all run in the required
PostgreSQL shards, held there by `race-protocol-ci-job.test.ts`. Both
orders are covered for each writer and each cycle, and each old order that
formed a cycle deadlocks (probed); the delete's suite also shows a
Payment-first writer making it refuse at once. The positions are pinned in
`manual-booking-payment.test.ts`, `manual-refund-task.test.ts`,
`booking-change-request-execution.test.ts`,
`booking-exception-execution.test.ts`, `booking-request.test.ts` and
`member-lifecycle-actions.test.ts`. This is not a census of every `lock(1)`
writer: the settle body, its reversal, the Stripe path, the refund-task
closure, the three approvals and the member hard-delete were checked, and the
rule above is what a new writer follows.

#### Merge never holds a Member row while waiting for another (#4855)

The #4840 rule orders the booking row against a writer's first Member key share.
It does not order several Member key shares against each other, and it does not
fence a write merge never reaches through a booking row. Merge's participant
statement was one blocking `SELECT … ORDER BY "id" FOR UPDATE`, which locks rows
in id order and holds the earlier ones while it waits for a later one. A writer
that held a later row and then named an earlier one closed a cycle. Reproduced on
real PostgreSQL, both with the officer as the duplicate L and the booking at a
lodge outside merge's prefix:

- a locked-period change-request approval: its claim takes L's key share, merge
  locks the survivor M (sorting first) and waits on L, and `modifyBookingBatch`'s
  credit to the owner M then waited on merge; merge died with `40P01`;
- a held booking-request approval by L, who did not quote the hold: its guest
  swap takes M's key share (a key share does not queue behind a waiting
  `FOR UPDATE`), merge locks L (sorting first) and waits on M, and the booking
  update naming L (`createdById`) then waited on merge; the approval died.

No writer-side order can rule this out. Key shares are taken implicitly, in
statement order, and one INSERT checks its foreign keys in schema order, not id
order; the writers (the three approvals, the refund-task closure, the admin
credit-adjustment review, the edit doors run by an officer) do not know their
whole member set in advance. A per-writer fence (refusing an officer write while
its actor is merging) would need a census of every writer. So the rule is merge's
own: **merge never waits for a Member row while it holds another**
(`withMemberMergeParticipantRows`). Each attempt is one sorted
`FOR UPDATE SKIP LOCKED` in a savepoint; a partial result is rolled back, merge
waits for the first skipped row alone under what is left of the #2623 T6 budget,
releases it, and tries again (the #2623 T6 paragraph, "Member merge owns the
blocking counterpart", under "Same-owner coverage takes a per-owner key (#2576)",
has the mechanics). A lock merge waits for while holding no
other Member row cannot close a cycle through Member rows. The writer commits and
merge then takes its rows.

#4876 extends that one level outward. The nulls, resolvers, moves and plan run
inside the same savepoint, so a busy Member row rolls them back before the wait.
A writer that already holds a participant's key share and then updates a row
merge moved — a completing hut-leader sign-off, a locked-period allocation
rewrite — used to wait on that row while merge waited on the key share. Merge
now holds none of those rows while it waits, so the writer commits and merge
retries. The retry moves only the ids captured before the wait, so a column
that starts naming the duplicate during the wait stays put and the residual
check below refuses it (#4855): the reviewer's and the closure's officer stay
on the duplicate. The retry re-derives the partner-share lodge set before it
moves anything and try-locks a lodge the opening prefix did not cover, so that
committed booking is what the new attempt plans against. A lodge that appears after that
re-derivation — while this attempt waits on a booking row, for example — is still
`partner_share_lodge_drift`: the proof under the Member rows compares against the
set this attempt locked. The class is open-ended, so the fence stays in merge
rather than in a census of writers. Proved by
`member-merge-moved-row-races.realdb.test.ts`.

That leaves the second half of #4855: what the writer committed. Merge re-points
the duplicate's relations before its Member rows, and an UPDATE sees only
committed rows, so a write naming L that was in flight then commits past the move
(the approval's `reviewedByMemberId`, the hold's `createdById`). The loser delete's
`onDelete` then cleared it (`SetNull`: the reviewer silently gone, reproduced),
dropped it (`Cascade`) or failed the merge with an unmapped FK error
(`Restrict`). So, once merge holds its Member rows, **any row still naming the
duplicate refuses the merge** with `merge_drift_in_transaction` and the relations
in `driftFields` (`member-merge-residual-references.ts`). Under the Member rows the
set cannot grow: naming L is an FK write, which needs L's key share. The relations
come from `MEMBER_MERGE_RELATION_SPECS`; `cascade` relations, the `movedLast`
Payment attribution (#4823), the Member self-relations (#2437's step-5 re-check)
and the late-swept `HostingCoverageReevaluation.member` (#2597) are excluded, each
with its reason, pinned by `member-merge-residual-references.test.ts`. It replaces
the two checks merge had for `Booking.member` and `BookingGuest.member`, at the
first one's place, before the D4 transfer. It refuses rather than moving: a late
move would lock those rows after the Member rows, the order #4840 forbids, and
would absorb rows the preview never showed (#2437). Reads take no row locks.

So in every such race the writer commits what it recorded, against a duplicate
who still exists, and merge returns its 409; the operator re-runs the preview.
No advisory key is added and no writer changes. Merge's order is in "Member
merge — dual member-lifecycle lock". Proved against real PostgreSQL by
`member-merge-loser-officer-races.realdb.test.ts` (run in a required
PostgreSQL shard, held there by `race-protocol-ci-job.test.ts`): the two
approvals above and the reviewer case, plus a `Cascade` and a `Restrict` row
written in the window; restoring the single blocking statement deadlocks both
approvals, and removing the refusal clears the reviewer (both probed). The
statements are pinned in `adult-member-hosting-queue-participants.test.ts`, the
position in `adult-member-hosting-coverage-lock.test.ts`, and the row-lock count
in `advisory-lock-guard.test.ts`.

#### A row the surviving member gains mid-merge (ALP-1299)

The surviving member has the opposite case. Merge takes its Member rows after its
moves, so a write naming the survivor can commit between merge's read of both
sides' rows and its move, and take the key one of the duplicate's rows is about to
move to: a notice they open mid-merge. The move then breaks the unique key. Merge
refuses that P2002 with the same 409, `merge_drift_in_transaction`, with the model
in `driftFields`, and logs the database's error with the key's name. It does not
try again: that would settle the clash by dropping or changing a row, and only a
fresh preview puts that in front of the admin first. The duplicate's joining-fee
invoice link moves later, under the Member rows, and is refused the same way: the
Xero worker can finish the survivor's own invoice without touching a Member row.

A school approval keeps the officer's chosen contact even if they taught last
year (ALP-1313). After `lock(1)` and the lodge key, `addSchoolContactOnce`
locks just that school's `TEACHER` rows in id order before taking a new place
on the list. Merge takes no `lock(1)`. It moves a teacher by locking their row
and then claiming the survivor's unique key. Claiming the key first in approval
would leave each waiting for the other when approval deletes old teachers.

Approval reads the mapping again after the row lock, so a teacher moved by a
merge that finished first becomes a `CONTACT` too. A current teacher's upsert
still wins for the same member id. Existing `CONTACT` rows need no write or
wait. `skipDuplicates` still covers a merge adding such a row after the read.
Only a failed member foreign key on this contact write becomes the usual
missing-contact 404. The approval rolls back. Both orders and the missing
member are exercised in `member-merge-late-key-races.realdb.test.ts`.

#### Merge never holds one of the duplicate's bookings while waiting for another (#4860)

`applyMoves` re-points the duplicate's bookings with one `updateMany` of the
ids captured before any mutation (`Booking.member`). `Booking` is indexed on
`memberId`, and for one member that index is insertion order, not id order.
Measured on PostgreSQL 16: an approval that already holds the later-inserted
half of a split pair (`lockBookingRowForOwnerRead`, `FOR NO KEY UPDATE`) and
then updates the earlier half deadlocks with that update (`40P01`). Merge
holds the earlier row and waits for the later one; the approval holds the
later row and waits for the earlier one. Sorting the approval's locks does not
close it. Booking ids are cuids, monotonic only within one process, so id
order and insertion order disagree, and the same crossing still deadlocks.

The sibling is the split parent or child (`hostingSiblingWhere` in
`adult-member-hosting-review.ts`: the other live booking of the same member).
The policy-exception approval, the change-request approval, cancel, date edits
and the other callers of `reconcileAdultMemberHostingReviewWithSiblings` all
have this shape. They are unchanged. #4876's attempt rolls the moves back only
when a Member row is busy. This deadlock is inside the `Booking.member` update,
and PostgreSQL aborts the transaction (`40P01`) rather than returning to the
savepoint.

So the rule is the Member-row rule, on the captured set. Inside the attempt, at
the `Booking.member` arm and not before it, merge try-locks those ids with one
sorted `SELECT 1 … ORDER BY "id" FOR NO KEY UPDATE SKIP LOCKED`, counted rather
than read (`INV-OPS-001`). The id sort only makes "first skipped" stable. It does
not have to match any writer. An empty captured set issues no statement.
Uncontended, the count equals the captured length, this transaction holds every
row, and the existing `updateMany` re-points `memberId` without waiting. A
short count probes the sorted ids until one returns 0, and throws. The attempt
savepoint rolls back — that releases every booking the try-lock took and every
row this attempt already wrote — and only then does merge wait for that one
booking, under its own savepoint (`member_merge_booking_wait`),
`set_config('lock_timeout', <what is left of the 10s>, true)`, then
`SELECT 1 FROM "Booking" WHERE "id" = … FOR NO KEY UPDATE`, then roll that savepoint
back so the row and the timeout are both gone before the retry. The deadline
is the same monotonic clock as the Member waits
(`MEMBER_MERGE_PARTICIPANT_LOCK_TIMEOUT_MS`). There is not a second 10 seconds.
Advisory keys taken before the attempt stay held during the wait.

Every booking lock here is `FOR NO KEY UPDATE`, the strength the `memberId`
update takes anyway (`memberId` is in no unique index). It conflicts with the
sibling writers' `FOR NO KEY UPDATE`, which is the cycle, but not with the
`FOR KEY SHARE` a child insert's foreign-key check takes on the booking (a
late `BookingGuest`, a `Payment`). `FOR UPDATE` would block every such insert
until merge commits, while merge may be waiting on its own later locks, and
would skip any booking a child insert had just touched. The hosting-queue
race that commits a loser-linked guest between the moves and the participant
locks hung on exactly that (#5004).

On the successful attempt the booking locks are held through the Member
`FOR UPDATE` and on to commit, which keeps #4840 (booking rows before the
Member rows). The single-booking wait releases its row before the retry, so it
does not invert that order. Merge never blocks on a booking while it holds
another. A row that is gone, a wait that runs out (`55P03`), or a budget found
spent at the next pass straight after a booking wait refuses with
the existing booking-ownership 409 (`merge_drift_in_transaction`,
`driftFields: ["Booking.member"]`). A budget spent after a later Member wait
names the hosting participants instead. A row that still exists but no longer names
the loser is locked by id, and the existing count check 409s the same way.

The other `Booking` column sweeps stay a blocking `updateMany`. They re-point
a different set. The split sibling is same-member, so both of its rows are in
the captured owned set: once that set is held entirely, or not held at all,
those writers cannot close this cycle. A cycle through a booking the duplicate
does not own is a different issue. No new advisory key (`INV-LOCK-001`);
advisory order is unchanged (`INV-LOCK-002`); the site is the existing merge
transaction (`INV-LOCK-003`). The try-lock and the one-booking wait are in
`member-merge-booking-lock.ts`; the attempt wrapper that calls them stays in
`adult-member-hosting-queue-participants.ts`. Proved against real PostgreSQL by
`member-merge-booking-row-races.realdb.test.ts`. The cost is the one #4855
accepted for Member rows: a contended merge redoes its moves inside the same
10 seconds, so a heavy merge against a busy booking refuses sooner, and the
operator re-runs the preview.

## The disciplines, by writer class

### Capacity claim → per-lodge lock, read-key → lock → re-read

The per-lodge lock key needs the booking's `lodgeId`, which you only know after
reading the row — so these paths cannot lock before their first read. The safe
pattern is:

1. Read only `{ lodgeId }` (plus any cheap early-bail fields). `lodgeId` is
   immutable, so keying the lock from this read is always safe.
2. `acquireLodgeCapacityLock(tx, lodgeId)` (after `lock(1)` if the writer also
   moves money — see below).
3. **Re-read the full row under the lock** and consume only that post-lock
   snapshot for the capacity check, pricing and claim.

`cron-confirm-pending.ts` is the reference implementation; the same shape is in
`booking-create.ts`, `payment-reconciliation.ts`, `group-settlement.ts`
(`commitChildrenToConfirmed`, keyed on each child's own lodge in sorted order),
the confirm-pending-guests / charge-saved-method (#3267) / waitlist-confirm /
switch-to-internet-banking routes, the booking modify/cancel/settlement
services, and
`xero-inbound/invoice-paid-effects.ts`. Skipping step 3 (acting on the pre-lock
snapshot) is a TOCTOU.

The admin exclusive whole-lodge hold route follows the same rule even though
the hold flag itself is row-scoped: it reads only immutable `lodgeId`, takes the
per-lodge lock, then re-reads status, hold state and dates. Both set-time
conflict queries and their audit metadata consume that post-lock snapshot, so a
concurrent date move cannot make the hold apply to one range while reporting
conflicts for an older range. Its status-guarded SET remains necessary because
cancel writers use the disjoint global lock and may still race the row update.

Existing bed-allocation moves (`moveBedAllocationsSameDate`, #2366) compose the
global and per-lodge tiers. They do not change booking status or money, but
cancellation prunes a cancelled booking's allocation rows under global
`lock(1)`: a lodge-only move could otherwise read a row, let cancellation
delete it, and then re-upsert it onto the cancelled booking. The
pre-transaction read resolves only the destination bed's immutable lodge key.
The transaction takes **global `lock(1)` first, then that lodge lock**, and
re-reads the source allocation rows and their persisted lodge nights under
both before funnelling every selected row through `manuallyAllocateBed`. If
cancellation won, the post-lock source read returns no row and the move writes
nothing. The row changes, shared-double partner promotions (with each causal
moved-allocation id) and audit rows all remain in that transaction; one
conflict rolls the group back. This writer takes no member lock because it
preserves every member-night footprint. Its custodian-hold counterpart takes
the same lodge key, cancellation takes the same global key, and the fixed
global -> lodge order introduces no inverse.

Reviewed bed-allocation removal (`applyBedAllocationRemoval`, #2594) is the
multi-row destructive counterpart. Its PREVIEW takes no lock and writes
nothing. APPLY resolves the immutable booking lodge plus the reviewed anchor
lodge before the transaction, then takes **global `lock(1)` → those lodge keys
in sorted id order → every selected or causal `BedAllocation` row in sorted id
order with `FOR UPDATE`**. Its first authoritative read refuses a matching or
causal row in any third lodge, so historical drift cannot be deleted under an
unrelated lodge lock.
ID- and bed-night-expanded queries use deterministic chunks of at most 10,000
values, preserving that one global row-id order while staying below
PostgreSQL's 65,535 bind-parameter ceiling. Every chunk remains inside the same
transaction; a later delete or promotion count mismatch rolls back earlier
chunks and their locks.
It re-runs the full preview under those locks and compares the supplied
`v1:<sha256>` digest before delete, partner promotion, or audit. A stale/moved
anchor, newly approved row, changed category, or concurrent lifecycle result is
a 409 refreshed preview with no partial mutation. The reset path never invokes a
planner; the separate explicit `runAutoBedAllocation` writer is merely a
counterpart taking the same global/lodge tiers.

Reviewed bed-allocation moves (`applyBedAllocationMove`, #2595) extend that
topology because a move can change both room occupancy and a confirmed-partner
shared-double consequence. PREVIEW is read-only and takes no lock. APPLY takes
**global `lock(1)` -> the complete sorted source, destination, allocation-booking,
guest-booking, and relevant-occupant lodge union -> sorted member-lifecycle
locks -> sorted canonical member-partner-link locks -> every selected and
causal `BedAllocation` tuple ordered by bed, night, primary/second flag, and
id**. It then re-reads the complete state and recomputes the `v1:<sha256>`
preview digest before any write. A newly discovered lodge or member family is a
stale-preview refusal, never an unlocked expansion. This path deliberately
takes no member-night lock: it preserves each guest's existing lodge-night
footprint and creates no missing guest-night or allocation row.

The authoritative preview covers every existing row for the selected night or
for that booking guest (up to 366 rows), including sparse and off-screen rows,
as well as destination room-night occupants, old-bed promotion candidates,
booking/guest/lifecycle facts, partner links, whole-lodge and custodian holds,
and exact guest-night eligibility. Unchanged rows participate in the digest
but not feasibility checks, promotions, writes, approval reset, or audit. A
changed approved row becomes an unapproved `MANUAL` draft; a vacated
shared-double second occupant is promoted in the same transaction. Guarded
update or promotion count drift rolls the transaction back. All changed rows
are written by one guarded `UPDATE ... FROM (VALUES ...)` statement rather than
up to 366 sequential round trips; the interactive transaction carries the same
explicit 30-second timeout and 10-second acquisition wait as the supported
366-night range writer. The disposable-PostgreSQL rehearsal installs a small
per-UPDATE-statement delay, proves the former sequential/default-5-second shape
times out and rolls back, then moves all 366 rows through the production path.
An all-noop apply
writes no allocation and no audit; a stale digest returns a refreshed preview
with no partial mutation.

The counterpart inventory is deliberate. Legacy same-date move, reviewed move,
explicit auto-allocation,
lifecycle reconcile, cancellation prune, room/bed inventory changes, manual
placement/range assignment, and reviewed removal all share global → sorted
lodge order before their allocation writes. Approval also row-locks the exact
matching allocations after those tiers: a lodge-scoped approval locks that one
lodge; the supported legacy club-wide selector locks the sorted immutable
superset of all current lodge ids before its sorted allocation-row locks, so a
newly matching allocation cannot enter from an unlocked lodge after a mutable
pre-read. Requested-room writes take global then the booking row, re-read the
requested room only after authority is established, and repeat the
"no approved row exists" predicate in the guarded member update. Thus approval,
removal, and requested-room editing cannot cross into a stale lock consequence.
The production-path PostgreSQL race harness exercises removal against move,
explicit auto-allocation, lifecycle reconciliation, cancellation, forced
delete/promotion/audit failures, and requested-room write versus room deletion;
the source contracts also pin approval and requested-room topology.

Bed-allocation mutation boundaries follow the same composition rule (#2593,
#2594, #2595).
The public lifecycle reconciler owns a transaction and takes global `lock(1)`
before resolving and taking the booking's immutable lodge lock; callers already
holding global use `reconcileBedAllocationsForBookingWithGlobalLockHeld`.
It takes the lodge key again if the caller already holds both. Those callers
can also use the explicitly named lodge-lock-held seam. Room/bed
inventory update/delete, manual placement/range assignment, reviewed removal,
reviewed move, and approval similarly expose transaction-owning public wrappers plus narrow
`*WithLocksHeld` internals for existing transactions. A caller must never pass a
client into a public wrapper to bypass lock ownership. The explicit board
auto-allocation write takes global first, then the selected lodge lock, and
re-validates that the selected lodge is still active before rebuilding the
complete scoped dashboard and plan through that transaction client and
constructing any insert row. The authoritative under-lock rebuild
re-reads active rooms and beds (including their current lodge/type/bunk shape),
booking/guest nights and eligibility, existing and approved allocations,
whole-lodge holds, and custodian bed holds, so a visible preview is never itself
a write plan. The narrow booking and hold checks are then repeated immediately
beside `createMany` as defence in depth. The planner's per-lodge priority order
changes candidate choice but introduces no lock key and never weakens these
hard predicates.

Two write-path rules on the lifecycle apply come from #2656 and are about
occupancy, not locks. **An eviction releases a bed-night only when no occupant
remains on it**, which matters because a DOUBLE may hold two rows from two
different bookings (#1701): displacing one of them frees nothing, so the planner
never drafts a row for that bed and the apply never writes one. And
**`createMany({ skipDuplicates: true })` is not the safety mechanism.** Against
a surviving PRIMARY it silently swallows the row — a displacement applied and
audited for a placement that never happened — and against a surviving SECOND
occupant there is no duplicate to skip at all, so the row is created and an
unrelated person lands in a double beside someone else's partner. Both payload
writes therefore re-read the live occupancy of their target bed-nights on the
writing client and drop any row whose bed-night is still occupied — logging the
disagreement at error level, since the corrected planner should never produce
one.

That occupancy filter runs **before** the displacements are applied, and it
must. Its exclusion set is asserted in JS against the SOURCE bed of each
planned displacement rather than read back out of the database, so a bed the
plan is about to free already reads as free to it; running it afterwards left
the displacements committed when the filter then emptied the payload, so a
provisional booking was evicted, and audited as displaced "so a capacity-holding
booking could claim it", for an allocation that was never written. The
justification pass (`justifiedDisplacements`) therefore consumes the FILTERED
payload: a row dropped by ANY write-time re-check — unallocatable booking,
custodian hold, whole-lodge hold, or still-occupied bed-night — takes its
displacement down with it. The exclusion is keyed
`sourceBedId:bookingGuestId:stayDate` rather than by guest-night alone, because
a MOVEd row still exists at its NEW bed and a guest-night-only key would forgive
it there, making the MOVE's destination read as free. The same apply also
promotes any second occupant its displacements orphan, on the same client, so
the shared-double invariant `INV-CAP-031`
(docs/invariants/booking-dates-and-capacity.md) holds on this path like
every other.
`existingAllocations` is ordered `(stayDate, bedId, id)` for the same family of
reasons: the planner is pure and deterministic, so its input must be too, and
an unordered read returned a shared double's two rows in either order.

Cron/waitlist counterpart writers keep their guarded claims inside that same
topology. Completion and past-waitlist cancellation re-read each candidate
under global → lodge before the status claim and reconciliation. Cross-lodge
waitlist offer/confirm paths lock affected lodges in sorted order, re-read the
offer/version epoch, and only the winning guarded claim reconciles. A lost
claim performs no allocation side effect. This is why settings or planner
changes must still reconcile against the current writer matrix rather than
assuming a route-local plan is safe to apply.

### Global-cohort money / status transition → global `lock(1)`

#### The global cohort: cancel, capture, settle, release and refund writers

Cancel (`booking-cancel.ts`), Stripe capture, the manual cash / off-Xero
mark-paid and its reversal, and the capacity-failed void
(`payment-reconciliation.ts`), the Internet-Banking hold-expiry release
(`internet-banking-payment-cron.ts`), the quote hold-release crons
(`cron-quote-expiry-reminders.ts`), the member-guest consent transitions
(`member-guest-consent-service.ts` — both the member/delegate approve-decline
path and the nightly expiry sweep `cron-member-guest-consent-expiry.ts`, because
a decline or a lapse reprices the booking, can elect account credit, AND releases
a bed, putting it in both cohorts), and the whole group-settlement lifecycle —
settle (`group-settlement.ts` `settleConfirmedChildrenAndNotify`), the reaper
(`cron-group-settlement-reaper.ts`), a failed card or bank-transfer settle's
release of its own claim (`group-settlement-release.ts`), `markGroupSettlementIntentFailed` /
`markGroupSettlementIntentRefunded`, and the organiser-cancel FAILED claim
(`group-cancel.ts`) — **all take `lock(1)`**, so any two operations on the same
booking or settlement mutually exclude. The group-settlement paths in particular
MUST share `lock(1)`: before #1881 the settle path took a per-lodge (default
lodge) key while the reaper took `lock(1)`, so a settle could race a reap into an
inconsistent settlement/child state. `markGroupSettlementIntentFailed` also
initially skipped the lock; #1881 wrapped it in `lock(1)` to match this claim, so
it can no longer execute between a multi-statement settle transaction's own
statements. Note the FAILED mark and the settle path both leave `FAILED` OUT of
their status-guard `notIn` set BY DESIGN: a settlement marked `FAILED` by a
`payment_failed`/`payment_intent.canceled` webhook whose money is then genuinely
captured (`payment_intent.succeeded` → settle) must still become `SUCCEEDED`, so
settle legitimately overwrites `FAILED` → `SUCCEEDED`. `lock(1)` guarantees the
two run whole-before-whole; it is not a veto on that transition.

#### An additional ask's queue excludes a capture of its balance (#4442)

**#4442: an additional ask's queue excludes a capture of the balance it carries.**
A replacement ask carries the unpaid balance of the live ask it supersedes
(`INV-PAY-098`), sized before its Stripe mint; its row and its supersede's
cancel rows are written after. Every writer of that row - the inline mint
(`withAdditionalAskQueueTransaction`: the edit doors, a review charge and the
currency re-issue), the re-issue's completion (`writeReissuedAskUnderRecovery`)
and the recovery runner's claim hold (`holdAdditionalIntentRecoveryClaim`) - first
takes `lockAdditionalAskQueue`: the existing global key, then the `Payment`
row, before any recovery-row claim (`INV-LOCK-002`; registered once,
`lockAdditionalAskQueue#1`, `INV-LOCK-003`). Each runs on
`ADDITIONAL_ASK_QUEUE_TRANSACTION_OPTIONS` (`maxWait` 10s, `timeout` 30s, the
`additional-payment-withdraw.ts` budget), because its intent already exists at
Stripe. Under the locks it re-reads the live balance through
`outstandingAdditionalAskCents`, the rule every ask constructor recorded it with
(`AdditionalAsk.paymentBalanceCents`, from the `Payment` the caller read), and
refuses any change with `CarriedAskChangedError`, rolling back the whole queue:
the minted secret was never offered, and the recovery row re-plans from the
`Payment` as it then stands. The pay page's currency re-issue answers that
refusal 409 `ADDITIONAL_PAYMENT_CHANGED` (reload). The capture's settle
(`markPaymentIntentTransactionSucceeded`) writes under the same `Payment` row,
so a capture committed first is read and refused. A capture landing later is
owned by the cancel row the queue committed: the webhook's or the runner's
superseded-capture hand-off refunds it, and the late-success release reads that
cancel row (`lateCaptureRefundState`) and leaves the invoice unsent, even where
the webhook's unlocked cancel-row check ran before the queue committed. Folded
waiting re-issues are not that live balance and stay owed. A frozen replay (no
figure it can re-derive) is fenced the same way on the balance its own read
saw. If an additional capture is already on the ledger, a frozen replay refuses
before minting on every attempt: its amount cannot distinguish the paid balance
from this change's own debt. The existing retry exhaustion alerts an officer to
reconcile the payments and collect only what remains owed. This includes fully
or partly refunded captures, whose effect on the frozen debt is also unknown.

The runner's re-stamp after the Stripe cancels writes nothing and fences only a
reduction, which orders on the `Payment` row, so it takes that row alone, not
the global key. A retry whose attempt wrote its row and then failed (that
re-stamp timing out, say) finds its OWN row - the intent the recovery recorded -
and resumes the post-write steps (the waiting invoice's attach, the deferred
invoice, completion) instead of reading the row as a later edit's overtake.
Stripe mint and cancel calls stay outside these transactions; no new key
(`INV-LOCK-001` through `INV-LOCK-003`). Proved against a real server in
`superseded-ask-invoice-carry.realdb.test.ts` (including a capture committing
while the queue waits on the global key, and a frozen replay) and
`additional-ask-reduction.realdb.test.ts` (the re-issue's door and runner).

#### Organiser child refunds from the combined card payment (#3653, #3956)

**#3653 adds the organiser child's refund out of the combined card payment
(`INV-PAY-114`).** Three writers join this cohort and mint no keyspace. The edit
doors write a child's refund debt (`reserveOrganiserChildModificationRefund`)
inside the transaction that already holds `lock(1)` and the per-lodge key; a
joiner's own cancel writes its one debt (`reserveOrganiserChildRefund`) in the
paid-cancel claim, after that claim's `lock(1)`, per-lodge key, the joiner's
member credit-ledger key (#3792) and `Payment` row lock - global, lodge, member,
row, the claim's existing order, adding no key of its own; and the organiser cancel
freezes one debt per child plus the settlement's plan in a `lock(1)` transaction
of its own (`planOrganiserCancelChildRefunds`). A failed refund is taken back
out by `recordOrganiserChildRefundStatus`, reached from the payments cron's
`reconcilePendingOrganiserChildRefunds` (`organiser-child-refund-read-back.ts`;
a pending refund read back from Stripe with no transaction open) and, since ALP-889, the refund-failed webhook (a
refund recorded at any status; it reads nothing from Stripe). It reads the
club's format before the transaction (#3565), then takes `lock(1)` and the
`Payment` row, in that order, re-reads the refund row and payment under them
(`isOrganiserChildRefundRow`), then claims with the refund row's status-guarded
refresh (`recordStripeRefundLedgerEntry`): only the writer whose refresh moves
the row from counted to failed reverses the mirror, settlement status and
ledger line, settles the payment's "none needed" credit note answers
([#6010](#an-officers-answer-about-a-voided-card-refund-note-6010)) and moves the
debt, so the webhook and the cron racing on one
failure take it back out once (proven by
`organiser-child-refund.realdb.test.ts`). The debt moves by a status-guarded
write fenced on `SUCCEEDED`: reopened `PENDING` the first time, and, when its
allocation already carries the reopen's marker, marked dead in the same
transaction through `markPaymentRecoveryOperationFailed` (`INV-PAY-056`, its
alert sent after the commit, by the claim's winner alone). Before either it
reads, under both locks, whether the debt has a completed "Paid another way"
close record (`cardRefundPaidAnotherWayClosesWhere`); the close takes the same
two locks before it writes that record, so a closed debt is never reopened or
marked dead
(`INV-PAY-142`). Both read
the combined headroom - refunds recorded on the intent plus debts still owed -
and insert in the same transaction, so two reductions cannot both spend the same
captured cents (proven by `organiser-child-refund.realdb.test.ts`). The recorder
(`processOrganiserChildRefundOperation`) runs the Stripe call with no
transaction open, then takes `lock(1)` and the child's `Payment` row
(`lockPaymentForRefundedTotal`) - global, then row - and commits the refund row,
mirror, Xero note, settlement status and the debt's close together, so a
concurrent headroom read sees the debt either owed or recorded. The status-
guarded recovery claim is the guarded claim before the provider effect.

A refusal the webhook reports before that record has written the refund's row
(`recordFirstSeenOrganiserChildRefusal`, ALP-889) joins the same writer and
adds no key: it finds the debt by the refund's `organiserChildRefundKey` with
no transaction open, then, under `lock(1)` and the debt's `Payment` row,
re-reads the refund row and the debt and inserts the row refused, at the
status Stripe reported (such as `failed` or `canceled`). The record
takes the same two locks, so it either wrote its row first (the refusal then
takes the ordinary path above) or finds the row refused and leaves the debt
owed. Both orders are proven on real PostgreSQL in
`organiser-child-refund.realdb.test.ts`, the first with the webhook queued on
`lock(1)` behind the record.

**#3956 adds a fourth writer of a child refund debt, and no key: a refund
appeal's approval (`INV-PAY-123`).** `PUT /api/admin/refund-requests/[id]#1`
already holds `lock(1)`, then (#4124) the child's Payment row. Under them the approval first re-reads the
request's status, so one another review settled while it waited answers
"already reviewed" rather than a cap refusal. On a booking the organiser paid
for by card it then reads the same headroom (`organiserCardAppealCap`), refuses
past it before the claim, claims the request with its status-guarded
`updateMany`, and reserves the debt (`reserveOrganiserChildAppealRefund`) in
that transaction - so a reduction, a cancel or a second approval queues behind
it and reads the debt as owed (proven by
`organiser-child-refund.realdb.test.ts`). The cap is zero while the group
cancel's own combined refund is unmade - a pre-#3653 plan on a settlement still
`SUCCEEDED`, or its `group_settlement_refund_recovery_` retry not yet
`SUCCEEDED` - because `executeGroupSettlementRefundPlan` records that refund
without reading this headroom. Stripe is called after the commit through the
recorder above, never by the route; the debt, not an inline refund, is the
durable record, so the approval's release path (`#2`) is never reached on this
branch.

The appeal's debt is keyed `organiser_card_appeal_refund_<request>`, outside
the `organiser_child_refund_` prefix a pre-#3956 worker routes to the executor.
During a blue/green window such a worker takes the row for an ordinary
modification refund, meets the allocation that names no real transaction, and
fails it before any Stripe call; the retry, with backoff, lands on a current
worker. Every current reader counts both prefixes (`isOrganiserChildRefundKey`,
`ORGANISER_CHILD_REFUND_KEY_WHERE`). A pre-#3956 headroom reader does not count
an appeal debt; each child's own room still bounds its refunds, and the
approval runs its debt inline on the new code.
On a rollback to that code an appeal debt also counts as an ordinary
modification refund: the old `listDeadCardRefunds` and its "paid another way"
close can act on it once it has used its attempts, and the old headroom readers
ignore it, with each cancelled child's own room still bounding it. That is
accepted for a short window; a rollback drains or closes these debts first.

#### Booking-ledger lines join the cohort (#3854)

**#3854 adds booking-ledger lines to this cohort and no lock.** The settle
posts each child's confirmation and share after its `lock(1)` and the sorted
child-lodge keys, beside the PAID flips; the organiser cancel's per-child claim
posts its plan refund and kept figure after `lock(1)` and the child's lodge key; the plan's recovery
replay posts beside the mirror's conditional update; and the #3653 recorder and
pending-refund sweep converge the child's refund lines after `lock(1)` and the
`Payment` row. Each is an insert after the locks the transaction already holds
(global, lodge, row), keyed so a replay inserts nothing; no key, order,
participant or provider call changes.

#### Retiring an unpaid ask at every reduction door (#3954)

**#3954 adds the retirement of an unpaid ask to every reduction door, and no
key** (`INV-PAY-120`). `applyPaymentAdjustments` already runs after the door's
`lock(1)`, its lodge key and, on a credit give-back, the member's credit-ledger
key; the retire (`retireUnpaidAskChain`) runs after the give-back, so the
member key still precedes every `Payment` row write. It writes the ask's
ADDITIONAL rows, queues their cancellations and retires a parked Xero operation
in the same transaction, then reconciles the mirror; the Stripe cancel runs
after commit. The counterpart writer is the webhook capture
(`markPaymentIntentTransactionSucceeded`), which takes no advisory key; so the
retire is a status-guarded `updateMany` re-asserting "still unpaid": a capture
committed after the read matches nothing and the edit rolls back (409); one
landing after the retire waits, and the committed cancellation hands it to
`REFUND_SUPERSEDED_PAYMENT`. Since #4217 the capture is no longer autocommit:
it takes the `Payment` row and then the ask's row in one short transaction. So
the retire takes the `Payment` row too (`lockPaymentForRefundedTotal`), first:
before it closes waiting recoveries and before it stamps the first row.
Stamping first and reaching the `Payment` row only at the reconcile would
deadlock that capture (40P01; proved, and closed, by the #4217 race in
`additional-ask-reduction.realdb.test.ts`). No key or provider call changes.
Its second counterpart (owner decision 9 Oct 2026) is the lockless recovery
runner replaying a failed mint (`CREATE_ADDITIONAL_PAYMENT_INTENT`): a waiting
recovery the reduction nets off is closed by a status-guarded `updateMany` on
the exact status and attempts it read, and the runner's claim is itself a
status-guarded `updateMany` that moves both. A claim first fails the close and
the edit rolls back (409); a close first leaves the claim matching nothing,
whether it was already waiting on the row or comes later. Review round 4: the
door reads the ask ONCE and hands that read to the options and the save, so a
capture between them meets only the fence. A recovery claimed within two
minutes rolls the edit back (409, "try again in a moment"); an older claim is
closed under its attempts and claim time, and the runner writes its row, its
intent id and its supersede's durable rows only while it still holds that
claim (`holdAdditionalIntentRecoveryClaim`, one transaction that re-stamps
`processingStartedAt`), so whichever commits first wins. A re-issued ask's
recovery is written in the edit's transaction; the door's own mint completes it
fenced the same way (`writeAskUnderDoorRecovery`). An increase folding a
waiting re-issue, or a waiting increase retry, in closes it with the same fence. #4052: when the door's write
loses that fence and the recovery ended SUCCEEDED without the door's intent (a
net-off, a fold, or the runner writing another intent under an amount-suffixed
key), or is still PROCESSING but already repointed by the runner's locked write
at another intent, and no row or recovery names it, the door cancels that
intent at Stripe after commit, under no lock; a runner claim still naming the
key, or one that wrote the same intent, leaves it alone. No lock or key changes. All proven on real Postgres.
#4631: the runner's side. When its claim hold matches nothing it wrote nothing,
and its transaction has ended; the runner then re-reads the recovery under no
lock, and only one closed SUCCEEDED by a net-off or fold note
(`askClosedUnminted`) with no row or recovery naming the intent has that
intent cancelled at Stripe, by #4052's own proof and cancel
(`settleLostRecoveryClaimHold`) - unless the runner adopted that intent by
matching (#4036) rather than minting it under its own key, which is never
cancelled. That terminal close is what the proof leans
on: every writer under that recovery - the hold, the door's fenced write, a
stale-reclaiming runner - is fenced on a claimable one, so none records the
intent after it. The owner check runs just before the cancel, as the door's
does, and sees any write that landed first; the gap between the two is #4052's.
The one recorder not fenced on that recovery is another edit's refused
replay adopting by match, and it takes only a sole open match of its own door
and amount, created by its own recovery row's creation plus the 60 s skew
(`latestAdoptableIntentCreatedAt`, #4036, #4079); that adoption landing
between the owner check and the cancel is the gap left. Reads and one provider call
only: no lock, key, participant or order changes. Proven on real Postgres.
#4652: the same proof, widened to the door's own rule (`closedWithoutIntent`):
any recovery closed SUCCEEDED without naming the intent, so also a stale
reclaim's runner that closed it with an amount-suffixed intent or none. Closed
is terminal: the claim takes only PENDING or FAILED, and the one re-arm of a
closed additional-ask recovery is a review charge's, whose replay never reaches
a lost hold. The credit-release ask settles its lost hold the same way. Its
recovery is never netted off or folded (`inFlightAskRecoveries` leaves it out),
so only the stale reaper and a reclaim move it; its Stripe key is scoped to its
release and minted only by that recovery's runner, and no refused replay adopts
its reason (`isIntentForOrdinaryAskPlan`), so once closed nothing records its
intent and its owner-check gap is empty. Accepted window, a stated limit: a
recovery still claimed, even by a runner that already wrote another intent,
or handed back to retry, keeps the stale attempt's intent - a credit-release retry
re-sizes and may mint under the same key, and Stripe answers with that intent.
It stays open, never offered, logged under the cleanup event, until the row
ends and its close-time sweep settles it; a row failed for good is now a proof
too (#4693). Reads and one
provider call only, after the hold's transaction: no lock, key, participant or
order changes. Proven on real Postgres through the credit-release writers.
#4675: the runner's SUCCEEDED close (`completePaymentRecoveryOperation`) was
fenced only off SUCCEEDED, so an attempt that read "nothing owed", stalled past
the stale reaper and woke after a reclaiming runner had minted the ask closed
that runner's row; its hold then lost and the debt was never asked for. The
close is now a status-guarded `updateMany` on the claim the attempt holds:
PROCESSING, its `attempts` and its exact `processingStartedAt`
(`heldPaymentRecoveryClaimWhere`, the claim hold's own fence). A claim time a
hold re-stamps travels with the attempt (the hold returns the re-stamped
claim), and the succeeded-intent hand-off reads back the claim its own write
took, under that write's row lock. A lost close writes and sends nothing: each
once-only epilogue hangs off its `true`, and the credit-release ask writes its
no-ask audit row in the close's transaction and alerts officers only after a
close it won. Only the webhook's close of a superseded intent Stripe reports
cancelled holds no claim and keeps the SUCCEEDED-only fence
(`completeUnclaimedPaymentRecoveryOperation`; its one caller is pinned by
`payment-recovery-completion-fence-census.test.ts`). So a lost hold #4631 and
#4652 settle now follows only a net-off, a fold or a reclaiming runner's own
close, and their proof stands. No lock, key, participant or order changes.
Proven on real Postgres (`credit-release-merge-into-edit.realdb.test.ts`).
#4676: a claim hold that THROWS - sizing or a merge moved under its locks, or a
write failed - rolled back and wrote nothing, as a lost one did, but its error
skipped the settle. Both runners now catch it, take the same
`settleLostRecoveryClaimHold` proof under no lock, then rethrow to the retry
(`markPaymentRecoveryOperationFailed`, fenced off SUCCEEDED, so it never
reopens a closed row). An adopted intent is still never cancelled, and is
logged `adopted`, never `left-open`: another edit's ask may hold it. Stated
limit: the re-read usually finds the row still this attempt's, which proves
nothing, so the intent stays open, never offered, logged `left-open` under the
cleanup event; a retry may record it, or mint another and leave it - which the
row's close-time sweep (#4693, below) settles once the row ends. Rejected
proof: "the next mint's amount-suffixed key differs". Sizing moves both ways
(an increase, a reduction, Xero's amount due), and a later retry back at this
figure replays the key inside Stripe's 24-hour window, Stripe answering with
the intent as first minted, not as cancelled; while the row is open nothing
proves the intent terminal. Reads and one provider call, after the hold's
transaction: no lock, key, participant or order changes. Proven on real
Postgres: the retry back at the figure records the kept intent
(`credit-release-merge-into-edit.realdb.test.ts`).
#4693: once the row ENDS - a later attempt closes it with another intent, a
reduction nets it off, an increase folds it in, or it fails for good - its
close-time sweep (`sweepAbandonedAskIntents`) lists the recent intents carrying
the row's own marker (`creditReleaseId`, `reissuedAskKey`, or the
`askRecoveryId` the runner stamps on its own ordinary intent by a metadata
update after the mint, never in the create its replay must repeat) and settles
each the row does not name by the same proof (`closedWithoutIntent`, which now
also takes a row failed for good: no claim, door or reduction reaches it again)
and owner check. Classification (`INV-LOCK-001`..`003`): the sweep, the stamp
and the history read are reads and provider calls only, run after the runner's
attempt has returned, after the edit's commit and its own mint
(`createModificationAdditionalPaymentIntent`), or after the terminal failure's
status write - never inside a transaction, each Stripe request bounded (5s, no
retries); it
takes no lock, key or tier, and changes no participant or order. A cancel racing
a writer is the same owner-check window #4652 already states. Reconciled with
#4652 (PR #4674), #4675 (PR #4689) and #4676 (PR #4694). Proven on real
Postgres for the credit release and the runner's re-issue
(`credit-release-merge-into-edit.realdb.test.ts`,
`additional-ask-reduction.realdb.test.ts`).
#4690: the one epilogue #4675 left hanging off a won close - the
superseded-payment refund's notice - lost it whenever its attempt was reaped
after the refund: the next claim read nothing outstanding and closed silently.
The notice now runs before the close and carries its own once-only keys, all
named for the recovery row, so any attempt that made or finds the refund may
call it: the member email's durable `EmailLog` row (primary key, for the retry
worker to send), and `AlertCooldown` once-ever claims for the records and the
admin alert (a conditional `updateMany` or a unique-guarded insert), with a
sent marker; an alert claim older than the stale reaper's threshold and never
marked sent is a dead attempt's, given back under its exact stamp and sent,
and a younger one is a sibling's still sending, so the row waits with its
attempt handed back (`waitPaymentRecoveryOperation`). The claim, give-back and
takeover are the one shared sequence (`sendAdminAlertOnceEverWithTakeover`)
the unrecognised Stripe payment alert also uses.
The next claim proves the refund the row's own by a bounded Stripe read
(exact runner metadata) and a ledger read, outside any transaction. None of
these is a lifecycle, settlement-money, capacity or credit writer, so no
advisory lock is taken (`INV-LOCK-001`), no key is minted (`INV-LOCK-002`) and
no site is registered (`INV-LOCK-003`); the close keeps its claim fence. A
report not settled throws before the close, so the row is retried. Proven on
real Postgres (`superseded-refund-notice-once.realdb.test.ts`).
#4699: the attempt sizes its refund on a second plain read of its charge row,
taken after the resend preflight's recording (`INV-PAY-145`) and before its
Stripe request, outside any transaction. A read, not a writer: no advisory lock
(`INV-LOCK-001`), no key (`INV-LOCK-002`), no site (`INV-LOCK-003`). A refund
another door makes between that read and the request is the race `INV-PAY-145`
states: Stripe refuses the excess and the row retries, moving no money twice.
#4858: a row with no stored plan then reads its payment, a third plain read,
and holds if another door's refund since it was raised sizes it (see
"Charge-backed refund recovery preflight" below).
Round 6: the retire closes waiting recoveries before it stamps the rows - the
runner's own order (its claim hold writes the recovery, then its row; since
#4217 both take the `Payment` row before either) - and a
deadlock or write conflict there is the same 409; the runner re-checks its
claim after its Stripe cancels, before queueing any invoice on its intent. The
billed-offset invoice-correction note is enqueued inside the edit's
transaction, after its locks, under the enqueue's own-key dedupe and no
advisory key; it is raised after the edit's own note, waiting while that note
is queued or running and - round 7 - while the edit expects one its Xero leg
has not queued yet (recorded on the note's payload), for up to six hours, after
which the repair pass hands it to a person. Round 8: while it waits for a note
not yet queued it is requeued under `BILLED_OFFSET_AWAITING_OWN_NOTE`, and the
outbox scan leaves it out for five minutes at a time rather than give it an
oldest-first slot on every kick; "the edit's own note" is one predicate
(`isOwnModificationNoteOperation`) for the wait and the repair pass, either
kind, a FAILED one counting as present. Round 7 also: the door's mint
re-reads its new intent's row after its Stripe cancels and queues no invoice,
and offers no client secret, when a reduction withdrew it meanwhile (a retire
landing after that read leaves an invoice parked on a cancelled intent, which
the stale-wait reaper retires). Round 8: only a retired row is "retired"
there - a paid one, one not found or a failed re-read is live; #4052: retired
is withdrawn, or FAILED with a queued Stripe cancellation, the supersede stamp,
or Stripe reporting the intent cancelled or gone, so a declined card is live.
That Stripe read (`readOpenProviderIntent` from `isMintedAskStillLive`) is a
provider call made only outside any transaction or lock: the door's after its
commit, the runner's after `holdAdditionalIntentRecoveryClaim`'s transaction
has ended - and
the door still returns the intent's id, so the increase's Xero leg parks its
invoice on it rather than raising it unpaid; the reduction names the
increase from the edit its mint stamped on the row
(`PaymentTransaction.bookingModificationId`), so the repair pass never bills
it again. A recovery is settled by its own row (`findOwnRecoveryRow`, #4015),
and only a frozen one also by a later ask, so a later ask cannot overtake
money the replay can size; the replay reads Stripe first, outside any
transaction, and waits (attempt handed back, for up to seven days) while
Stripe is taking money on the ask it would carry; and
both minters of a re-issue resolve its Stripe customer one way
(`resolveAskCustomerId`). A deadlock mapped to the 409 is logged and kept as its
cause. Deploy window: the previous release's recovery runner, still draining,
can replay a re-issue's recovery this release wrote; it mints under the same key
with its own request and no metadata stamp. If it writes its row, that intent is
the ask and this release's mint of the key writes nothing. If it dies between
mint and row, this release's replay meets an `idempotency_error` the metadata
lookup cannot answer, retries, and fails for an officer, as any exhausted
recovery does. (Round 8: the lookup scans the resolved customer's intents,
then the account's, so a different customer does not hide it; an intent with
no metadata stamp still cannot be found.) The draining release's outbox can
also take a billed-offset note this release queued: it raises it with no wait,
possibly before the edit's own note - which is still raised beside it, the
scoped link refusing it nothing (round 6) - and its inbound credit-note sync,
which does not know the scope, can fold that note into
`Payment.refundedAmountCents` as cash. The booking-vs-Xero repair pass does not
touch that total: it finds the scoped note present and queues nothing. This
release's next inbound sync of a credit note on the payment recomputes the
total without it - lowering it for a bank payment; for a card payment the
raise-only floor (#1353) keeps the higher figure and sends the
refund-ledger-divergence alert, so a treasurer corrects it by hand. A stated
limit of the window, not of the release. An ORDINARY increase's door and
replay share one request (`INV-MOD-060`, #4036), so in the window an old
door's row replays byte for byte under this runner, a new door's row the old
runner replays is refused and backs off until this runner replays it, and an
intent the old runner minted under its own reason was adopted only as the one
unrecorded match no other in-flight recovery of the booking could own. #4079
removed that case once no pre-#4036 recovery row remained. Intents under the
runner's reason are still minted, by a row whose key names no door and by a
currency re-issue of a row the runner recorded; in #4079's deploy window the
#4077 release's runner treats those exactly as it always did, and the #4079
runner never adopts one.

#### Retiring an ask on an ended booking, and the never-captured cancel (#4316)

**#4316 adds the edit minter's retirement of an ask on a booking that has
ended, and no key** (`INV-ADDPAY-044`). The ordinary doors decide the ask under
their `lock(1)`, but `createModificationAdditionalPaymentIntent` runs after
their commit holding nothing, and the paid cancel's claim (global, lodge,
member, then the `Payment` row) retires only the intent the mirror it reads
under that row names. The ROW LOCK orders the two writers. The minter's row
write (`upsertPaymentIntentTransaction`) takes the `Payment` row before it
writes, as the claim does before it reads the mirror: a claim that held the row
first committed before the row was written, so the minter's plain re-read of the
booking after the write sees CANCELLED; a claim that took it after reads the new
intent on the mirror and retires it itself. So the re-read needs no lock of its
own, and neither writer can miss the other. On CANCELLED or BUMPED the minter
retires through the claim's own routine (`failOutstandingAdditionalAskInClaim`,
moved to `booking-payment-cleanup.ts` and shared) in a short transaction that
takes the `Payment` row first, then writes the mirror, the intent's row
(`markPaymentIntentTransactionFailed`) and the recovery row - the claim's own
order after its advisory keys, with none before it. It takes no `lock(1)`: the
status it acts on is terminal, so `lock(1)` would exclude nothing it needs
excluded, and the capture it might race takes only the `Payment` row. The Stripe
cancel runs after that commit (`runPaymentRecoveryOperationNow`), and the
recovery's key is the claim's (transaction and intent), so the two writers queue
one row. A minter that finds the ask already FAILED leaves it to the cancel's
Phase 2. The check before the provider call is a plain read too: a booking
cancelled first is asked nothing.

**The never-captured cancel branch is a counterpart too** (review round 2). A
fully REFUNDED payment reads captured to the minter but cancels down that
branch, which used to read its payment with no row lock and queue no
cancellation, so the two could both miss. Its claim now takes the `Payment` row
FOURTH - `lock(1)`, the per-lodge key, the member credit-ledger key, then the
row, the paid claim's own order (`INV-LOCK-002`). Under the row it re-asks the
paid-path question (`paymentEligibleForPaidCancelPath`, review round 3): an
ask's capture webhook takes only that row, so a REFUNDED payment read before it
may hold captured cash again, and the claim then refuses with the 409 and the
retry takes the paid path. Only a won status-guarded claim then retires the ask
(`failOutstandingAdditionalAskUnderRowLock`, the same routine) and flips the
payment FAILED - a lost claim writes nothing - and the ask is cancelled at
Stripe after commit.
Nothing it calls after the row takes a key the paid claim takes before it (the
hosting reconcile comes after the row in both), so no new order exists.

**A retirement is durable before it runs.** After its booking re-read finds the
booking ended, the minter queues the intent's `CANCEL_PAYMENT_INTENT` row on its
own, autocommit and under no lock, before the retirement transaction; the
transaction's write of the same key lands on that row. A transaction that fails
(a deadlock, a timeout) therefore still leaves the cron to cancel the intent and
mark its row FAILED. The recovery runner's replay of a failed mint
(`processCreateAdditionalPaymentIntentOperation`) runs the same two guards: its
row write is inside its claim hold (`holdAdditionalIntentRecoveryClaim`), which
takes the `Payment` row before either write since #4217, so the same ordering
holds. It re-reads after that transaction commits, retires through the same
routine and closes its recovery row; a failed retirement THROWS, so the row
backs off and retries, and its check before the mint - ahead of the settled
check, which would read that ask's own row as settling the debt - retires the
ask the failed attempt left outstanding. A currency re-issue
(`reissueAdditionalIntentInClubCurrency`) writes its row through the same
`upsertPaymentIntentTransaction` and runs the same two guards. Proven - cancel
before the mint, between the provider call and the row write, queued on the
`Payment` row in both orders (the never-captured branch's included), and the
runner's replay - by `ended-booking-ask-mint-race.realdb.test.ts`.

#### The organiser's hand-back joins the claim (#4042)

**#4042 adds the organiser's hand-back to the same claim, and no key.** An
Internet Banking settlement's per-child claim, after its `lock(1)` and the
joiner's mirror, books that joiner's share on the one `ManualRefundTask` keyed
`group-organiser-hand-back:<settlement id>` (`recordGroupOrganiserHandBackShare`,
`INV-PAY-124`): the first share creates it, each later one sets it, by a
status-guarded `updateMany` while OPEN, to the total derived under the lock
(the joiners whose refund lines are on the ledger, those a group task records,
and its own, less closed group tasks), and one booked after it closed creates
a supplementary task keyed per joiner. That per-child claim is the ONLY raise
site - it runs on the first cancel and on the reaper's resume, both through
`settleGroupBookingOnOrganiserCancel` - and the plan's recovery replay never
raises it (an Internet Banking plan is never replayed). Each step is a
find-then-write made single by the claim's `lock(1)`, with the unique key as
the backstop; it reads ledger lines and children under that lock and makes no
provider call. **Its alert adds one `lock(1)` participant,
`updateGroupHandBackAlertRecord`** (registered as
`updateGroupHandBackAlertRecord#1`, `INV-LOCK-003`). Once the children loop
ends - and from the reaper's own task-keyed sweep of OPEN group tasks older
than the resume grace (by `updatedAt`, which every growth moves) with no alert
sent, skipping a group that still has an active organiser-settled joiner - a
run CLAIMS each unsent alert: a short transaction takes `lock(1)` first, reads
the database's time, re-reads the task and writes a 30-minute lease
(`alertClaimedAt`), but only on an OPEN, unsent task with no unexpired lease.
Only the winning run sends, after that commit, so two runs never send at once;
it then records the send (`alertSentAt`, lease cleared, retried three times)
through the same writer, or, when the send reached nobody, gives the lease back
and counts it (three and no run tries again). The guarantee is AT LEAST ONCE:
a crash, or a record that never lands, between the send and the record lets
the lease expire and the alert repeat. Every write to `reviewContext` - the
lease, its release, the record and a claim's growth of the task - takes
`lock(1)` and re-reads first, so none drops another's fields; the growth's
`updateMany` is fenced on status only, since a fence miss there would raise a
supplementary task. It takes the key ALONE, holds it for a read and an
update, and makes no provider call inside. Its
COMPLETION joins the cohort too: `resolveManualRefundTask` takes `lock(1)`
first for this task (as for an edit review, a non-cancellation hand-back and,
since ALP-1117, a part-payment review, `resolveManualRefundTask#1`), so a growth and a completion never interleave,
and a completion must name the total its screen showed; a grown one is
refused. No new key
or order.

#### Deleted-modification refund tasks and late-capture holds (#2700, #3639)

**#2700 adds one more, and it is the smallest participant in this cohort.**
`raiseDeletedBookingModificationRefundTask`
(`src/lib/deleted-booking-modification-payment.ts`) creates the OPEN
`ManualRefundTask` for a booking-modification payment Stripe captured against an
already-deleted booking (`INV-ADDPAY-036`). It is a settlement-money writer, so
it joins this cohort rather than minting a keyspace — and specifically the cohort
`booking-cancel.ts` is already in when IT creates a `ManualRefundTask`. It needs
the key because the write is a find-then-create, which is not atomic on its own:
two simultaneous confirms of one capture would otherwise raise two OPEN tasks,
and two operators would refund one payment twice. It takes `lock(1)` and
**nothing else**, holds it across a duplicate-task check, a refund-fence read
and the create, joins no capacity or member-credit tier, and every Stripe call
on that path is made by its caller outside the transaction — so it composes with
nothing and reverses no order.

**#3639 adds its sibling on the webhook side.** `holdLateCaptureForTreasurerIfRequired`
(`src/lib/late-capture-refund-hold.ts`) raises the treasurer-approval
`ManualRefundTask` for a late capture when the club has chosen approval over an
automatic refund (owner decision 26 Sep 2026) — from either late-capture handler
or the superseded-intent hand-off (webhook hook or recovery cron). Same shape, same
reason: a find-then-create keyed on the payment intent, which must also see the
#2700 raise's OPEN task for that intent (and marks it rather than raising a second).
It takes `lock(1)` and nothing else, makes no provider call inside, and the #2700
raise also matches this task's `lateCaptureApprovalIntentId`, so whichever writer is
second finds the first's row. From the cron it runs after the operation's claim and
outside any other transaction, so it composes with nothing.

**ALP-1051 adds a read before the primary handler's automatic refund**, and
ALP-1052 before the change payment's, which now sends through the same
`refundLateCaptureFromOwnCharge`, and before each slice of the Xero repair's
late-capture refund (`applyLateCaptureRefundRepair`). None of the three holds a
lock when it asks; the read takes its own.
`lateCaptureSliceFitsFreeCash` (`src/lib/late-capture-free-cash.ts`) takes `lock(1)`,
then the booking's Payment row, and reads what the capture's own charge has free of
other open card refund rows (`readCardPlanHeldBack`, `INV-PAY-178`): the treasurer
approval plan's order and reading. Read-only, no new key, no provider call inside;
the send follows outside it. Where the slice does not fit, nothing is sent and the
capture is held through the hold above (the repair: the action fails, sending
nothing; a legacy plan-less repair refund reads `readOpenCardRefundDebt` instead,
unlocked: it can only refuse, and a row committed after it is the limit below)
(`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). It sees rows committed before
it. The send in flight has no recovery row, so since ALP-1054 the one hold-back
every door reads (`readCardPlanHeldBack`) also counts each unreleased
member-money refund reservation on the charge whose Stripe key no open card
refund row's prefix covers: from the send's reservation until its refund is
recorded (the release commits with that record), across the Stripe call, an
appeal, an edit review or the runner's first plan for a plan-less row plans past
it. The reservation step takes the booking's Payment row, which every such door
holds when it reads, so a door either sees the reservation or commits before it
is written. The asking sender's own reservations are left out (its Stripe key
prefix: the webhooks' and the treasurer approval's are one), a stale key of its
own included. No new lock or key. The limit is the window before the
reservation: a door may plan onto the charge between this read's commit and the
reservation (database work only, except that the Xero repair checks every slice
before it sends any, so a later slice's window also spans the earlier slices'
Stripe calls), or during an unreserved send. Whichever reserves second is
refused (`C1_source_cap`, or Stripe's charge cap) and held for a person: the
door's row, left owed (`INV-PAY-145`), or the late capture, held for a
treasurer. Nothing is paid twice. A replay whose slice key
already holds an unreleased reservation skips the read and re-sends under the
same key.

The middle read is a **refund fence**, and it is why the read must be inside
this lock rather than beside it. The transaction row for this intent is re-read
under the key and the raise is skipped when Stripe has already refunded the
capture — `refundedAmountCents >= amountCents`, which is the field that survives
`markPaymentIntentTransactionSucceeded` writing `SUCCEEDED` back over a
`REFUNDED` status. Read outside the lock it would be stale exactly in the
interleaving it exists to catch: a webhook refund committing between the check
and the create.

#### Refund shortfall tasks in the paid cancel and the capacity void (#4097, #4154)

**#4097 adds creates inside the paid cancel's own claim, and no key.** When an
own-card cancel's frozen card refund plan carries less than the refund due,
`raiseCancelCardShortfallHandBack` reads the payment's captured non-card
charges and inserts up to two hand-backs for the rest in the claim
transaction, after the plan's recovery row, under the locks the claim already
holds (`lock(1)`, the lodge key, the member's credit-ledger key, the `Payment`
row), in that order. Each is an insert on no conflict under a unique
`occurrenceKey`, not a find-then-create, and the claim's status flip is already
single-flight. Completing one takes no advisory key, as a cancellation
hand-back's never has; before its claim it takes the `Payment` row
(`lockPaymentForRefundedTotal`) and reads the cancel's card refund recovery
row, refusing while that row is not SUCCEEDED, so a completion and the card
refund's recording are serialised by the row every refunded-total writer takes
first. Its Xero refund note is an outbox row queued inside the completion
transaction, with no provider call (`INV-PAY-129`).

**#4154 adds one more create, inside the capacity void's claim, and no key.**
Where the race's frozen card refund plan is short of the charge, the settle
inserts the part to check of the same task (`raiseCapacityRaceRefundShortfallTask`)
after freezing the plan, under the locks it already holds (`lock(1)`, the
lodge key, the member's credit-ledger key where it takes one), on no
conflict under its unique
`occurrenceKey`. A key already held is logged, never thrown, so the webhook's
settle never rolls back on it. Its completion is the one above, reading the
race's own recovery rows (one per intent, on the booking) beside the cancel's,
and it reads the race intent's captured charge under the same `Payment` row
lock its allocation then writes, on that charge alone (`INV-PAY-135`).

**#4154's guarded correction is a new writer of a charge's refunded total, and
takes no new key.** Where the race's charge holds too little for the task, the
completion lowers that one charge's `refundedAmountCents` to its recorded refund
rows before allocating, inside the same transaction and under the `Payment` row
lock (`lockPaymentForRefundedTotal`) - the lock every writer of that column
takes before touching it (`INV-PAY-103`), and which the writer
(`capacityRaceChargeForHandBack`) takes itself as well as its caller. It runs
after the card refund gate, which refuses only while the race's own card refund
recovery row, or a card refund on the payment that Stripe failed later, is not
SUCCEEDED. No other refund reaches the race's charge meanwhile: the booking is
cancelled, so no member cancel or edit refunds it; the correction refuses while
the booking or payment has any other refund task, which shuts out every
hand-back and "Paid another way" close; and a refund made in the Stripe
dashboard is checked before the transaction against Stripe's own
`amount_refunded` (read outside it, bounded, no retries), while its later
`charge.refunded` recording (`recordStripeRefundsAgainstTransaction`) queues on
the same row lock. Two completions of one task serialise on that lock too, and
the second loses the task's status claim. It writes through the shared compare-and-set
(`compareAndSetRefundedAmount`) taking the smaller of the row's total and the
rows' sum, so a writer that slipped past cannot be undone into a raise. The
payment's aggregate is re-derived in the same transaction
(`reconcilePaymentAggregates`). No `lock(1)`: a cancellation's hand-back
completion never takes it, and the correction moves no booking status or
capacity. A refusal anywhere later in the completion rolls the correction back
with it. **One window remains, and is stated rather than closed:** a refund made
in Stripe after the completion's Stripe read but recorded only after its commit
can still pay the member twice, since the read is outside the transaction and
no lock reaches Stripe. Its recording then meets the charge's cap, and
`recordStripeRefundsAgainstTransaction` alerts the officers after its own commit
(`alertCardRefundCapOverflow`, once per charge and set of counted refunds),
never inside the transaction.

#### The deleted-modification task's webhook counterpart in `deleted-booking-modification-payment.ts`: close or create under `lock(1)` (#2760)

Its counterpart writer is the **second `lock(1)` site in that file, and it did
not used to take a lock at all** — read this before assuming the webhook path
holds nothing. Until #2760 it was
`closeDeletedBookingModificationRefundTaskAfterAutomaticRefund`, a status-fenced
`updateMany` on `OPEN`, which is its own claim and needs no key: a webhook
replay, or an operator who closed the task first, simply claimed nothing. That
close covered only one ordering — a webhook arriving after the task exists — so
on every other ordering the automatic refund left no row at all.

It is now `recordAutomaticCancelledBookingRefundTask`, which **closes or
creates**, and that is a find-then-write rather than a single fenced statement.
Two Stripe deliveries of one capture, or a delivery racing the raise above,
would each see no row and each write one. So it takes `pg_advisory_xact_lock(1)`
— joining this cohort rather than minting a keyspace, the same key the raise
above and `booking-cancel.ts` take when they create a `ManualRefundTask` — and
**nothing else**, holding it across an `updateMany`, a `findFirst` and at most
one `create`. No provider call happens inside it: the Stripe refund that
triggers it has already returned before it is called, and the caller re-reads
`Booking.deletedAt` outside the transaction. It composes with nothing and
reverses no order.

**Its budget is `{ maxWait: 5_000, timeout: 10_000 }`, and this is the cohort's
only webhook-triggered participant, which is why the number differs from the
admin precedent.** The advisory wait counts against the interactive-transaction
budget, so Prisma's 2s/5s default is not survivable here: the longest-lived
holder of `lock(1)` in the tree is `assignBedRange`, which runs on
`{ maxWait: 10_000, timeout: 30_000 }` for a range write of up to 366 nights, so
an admin assigning a bed range concurrently with a Stripe delivery would blow a
defaulted budget with a `P2028`. Copying the admin precedent is the wrong fix in
the other direction — a webhook has Stripe's own delivery timeout over it, and a
handler that sits on a lock for 30s trades a lost row for a lost delivery. A
failure here writes a `critical` `booking.payment.auto_refund_record_failed`
audit row, and since #4149 the webhook then answers 500 (after its refund entry
and alert): a replay no longer refunds again (#3639), so Stripe's redelivery
writes the row (`late-capture-record-recovery.ts`). See `INV-ADDPAY-060` and `INV-ADDPAY-061`.

#### The late-capture handlers' shared writer and unlocked read, and settling an edit review on that lockless path (#4149, #3032)

**TWO CALLERS SINCE #2773, AND THAT CHANGES THE COHORT'S FOOTPRINT RATHER THAN ITS
SHAPE.** `handleCancelledBookingPaymentSucceeded` — the late-capture handler for a
booking's OWN payment — now goes through the same writer as its booking-change
sibling, via the shared epilogue in
`src/lib/cancelled-booking-late-capture.ts::recordAutomaticLateCaptureRefund`. Same
key, same budget, same single-key acquisition, no new tier and no new ordering: the
only difference is that one more Stripe event type can now be the thing waiting on
`lock(1)`. Both callers make every provider call outside the transaction, and both
re-read `Booking.deletedAt` outside it.

**#4149 ADDS CALLERS OF THE SAME WRITER, NOT A NEW PARTICIPANT.** A webhook
redelivery that finds a late capture refunded with no closed record row (an
`OPEN` #2700 task the refund never closed counts as none), and the nightly
credit-reconciliation self-heal before it raises a card note, both call this
writer through `recoverLostLateCaptureRecord`: same key, same budget, no new tier
or ordering. Each asks Stripe which door sent the refund BEFORE the transaction,
never inside it. The writer's row is the claim that makes the recovery
exactly-once: two deliveries, a delivery racing the self-heal, or a retried lost
write serialise on `lock(1)`, the later finds the row (`alreadyRecorded`), and
only the recovery that closed or created it writes its
`booking.payment.auto_refund_record_recovered` entry and re-sends the alert
(and, when the refunding delivery died before its entry, writes that too). A
hand-`COMPLETED` #2700 row beside a door refund is escalated instead, through the
writer's own #2774 escalation: its `critical` entry for every detection, its email
claimed once ever per capture (`sendAdminAlertOnceEver`, no lock: the claim is the
guard, and a send that throws gives it back). Proved on real
PostgreSQL by `late-capture-record-recovery.realdb.test.ts`.

**AND ONE READ THAT IS DELIBERATELY OUTSIDE EVERY LOCK (#2774,
`INV-ADDPAY-039`).** Before refunding, both handlers call
`findCompletedHandBackForLateCapture` — a single unlocked `findFirst` for a
`COMPLETED` `ManualRefundTask` on this capture, which means an operator has already
paid the member back by hand and refunding again would pay them twice. It takes no
lock, and it CANNOT be made to close its own window: since #5997 the #2700
hand-completion (`resolveManualRefundTask`) takes `lock(1)`, but serialising them would still require the
webhook to hold `lock(1)` across the Stripe refund round trip — the bounded-exception
rule in this document forbids exactly that. So the fence is documented as a
**window-narrowing** guard rather than a mutual exclusion: it shrinks the exposure
from the hours or days the task can sit `OPEN` to the duration of one Stripe call,
and the residue is detected afterwards by the locked `findFirst` inside
`recordAutomaticCancelledBookingRefundTask`, which reports
`existingStatus: COMPLETED` and is escalated to a `critical` audit row and an alert.
The fence read is NOT wrapped in a catch: a read that cannot answer must not be
turned into either answer, so the rejection reaches the webhook's outer catch, the
processed-event marker is cleared and Stripe redelivers against the same idempotent
refund keys.

**#3032 SETTLES MONEY ON THAT SAME LOCKLESS PATH, AND DELIBERATELY ADDS NO KEY TO
IT.** Completing an `EDIT_FINANCIAL_REVIEW` task now issues a Stripe refund, a
local allocation or account credit for the amount an admin confirms. The obvious
instinct is to serialise that against a concurrent edit or capture with `lock(1)`
— and it is the same instinct this section already refuses, for the same reason:
the Stripe refund is a provider round trip, and holding the global key across one
is exactly what the bounded-exception rule forbids. The guarantee is a **durable
claim, not a lock**. The existing status-guarded `updateMany` on `OPEN` is what
makes the settlement single-flight, so:

- every refusal is raised BEFORE the claim, so a refused completion leaves the
  task `OPEN` with nothing half-applied;
- the ledger writes sit AFTER it inside the same transaction, so a lost claim
  writes nothing — `applyLocalRefundAllocation` INCREMENTS `refundedAmountCents`
  and is not idempotent, so a caller placed beside the claim rather than
  downstream of it would silently double-consume the refundable headroom until
  the captured-cash cap tripped;
- the Stripe call happens after the COMMIT, and the refund DEBT is persisted
  BEFORE it, inside the claim transaction — the frozen per-transaction allocation
  plus the key prefix, exactly as `booking-cancel.ts` does it (#1349). Lock-free
  is not the same as recovery-free: without that row a crash between the commit
  and the provider call would leave a `COMPLETED` task, an untouched
  `refundedAmountCents` and no trace that money was owed, because this route
  writes no allocation of its own. The cron replays the frozen slices under the
  stored prefix, Stripe answers the repeat with the original refund, and the
  ledger dedupes on refund id.

#### Night prices on the lockless path (#3191, #3214)

**#3191 WRITES A SECOND KIND OF ROW ON THAT SAME LOCKLESS PATH, AND ALSO ADDS NO
KEY.** Settling a review may now also record what the booking's unpriced nights
sold for, which writes `BookingGuestNight.priceCents` for that guest strand and
re-bases `BookingGuest.priceCents` to the sum. The same reasoning applies twice
over: this rides inside the completion's transaction, whose single-flight
guarantee is the status claim above, and adding `lock(1)` here would put the
global key over the Stripe round trip that follows the commit.

What makes it safe against a CONCURRENT BOOKING EDIT - which rewrites those very
rows, in its own transaction, under its own locks - is a **compare-and-set on
every row it touches**, not a lock:

- each night is written with `updateMany` fenced on `priceCents: null`, so a
  night that has since acquired a price cannot be overwritten. `update` on the
  unique key would have found the row and written over whatever it then held;
- the strand's total is written with `updateMany` fenced on the value the plan
  was read against;
- a `count` of anything but 1 raises a 409 and rolls the whole completion back,
  so the task is still `OPEN` and its money question survives - the same answer
  `RefundAllocationRacedError` gives one row over.

The validation runs BEFORE the claim and the writes AFTER it, for the reasons
listed above; and the blanks are re-read on the caller's transaction rather than
trusted from the browser, so a screen minutes old cannot price a night the
booking no longer holds. `INV-MOD-036` carries the rest of the rule (legacy:
it settles tasks raised before #4317, which made every edit price itself).

**#3214's second caller is retired (#4344, wave C1 of #4302; owner decision D6).**
It let an officer record what a guest strand's nights sold for from the
booking's Admin tools card, outside any review, through the same writer and with
no key, because its total write was a no-op. The control, its route and its
plan were deleted with the officer review, so that writer's only caller is the
settle path above until wave C3 removes it. The writer keeps its create arm and
read-value fence for now; no lock site is added or removed, since the retired
caller took no advisory lock. The rate-derived backfill's own compare-and-set
(#3531) moved out to `rate-derived-night-price-store.ts` and is unchanged.

#### The booking's money columns and the promo row lock (#3219)

**#3219 ADDS THE BOOKING ITSELF TO THAT SAME LOCKLESS TRANSACTION, PLUS ONE ROW
LOCK, AND STILL NO ADVISORY TIER.** Once the strand write above has landed, the
booking's four money columns - `totalPriceCents`, `discountCents`,
`promoAdjustmentCents` and `finalPriceCents` - are re-priced from its strands, so
the booking can no longer disagree with its own nights. Same reasoning a third
time for the advisory tier: it rides inside the completion's transaction, whose
single-flight guarantee is the status claim, and a key here would sit over the
Stripe round trip that follows the commit. Safety against a concurrent booking
edit - which writes those very columns, in its own transaction, under its own
locks - is again a compare-and-set rather than a lock:

- the `updateMany` is fenced on ALL FOUR stored figures as they were read inside
  this transaction, so an edit that moved any of them underneath us matches
  nothing;
- a `count` of anything but 1 raises the same 409 and rolls the whole completion
  back, so the task is still `OPEN` and its money question survives;
- and the strand this settle just repaired must be one of the booking's own,
  carrying the value just written to it. Nothing cross-checks the guest id an
  `EDIT_FINANCIAL_REVIEW` context holds against its task's `bookingId`, so
  without that check a mismatched context would re-price one booking from another
  booking's strands - and an empty guest list would zero it.

**THE ONE NEW LOCK PARTICIPANT IS THE PROMO ROW, AND IT IS A TIER THIS
TRANSACTION DID NOT HOLD BEFORE.** The promotion follows the strands, so the
re-price re-enters `recalculateBookingPromo` - the tree's one recompute - which
`lockAndRefreshPromoCodeUsage` row-locks the promo code and re-reads its usage
counter, because a re-price can RELEASE a total-redemptions slot. Three things
make that safe to add here:

- **it is the only ADVISORY tier this transaction takes**, so it can close no
  cycle against a lodge, member or global key. The guide's order for the promo
  row is lodge -> promo row, and the settle path holds no lodge key; a
  concurrent booking edit that holds both acquires them in that order and this
  one waits behind it or is refused by the fences above. The transaction does
  hold ORDINARY ROW LOCKS besides - on the strand's guest and night rows, taken
  by the repair write BEFORE the promo row, where `waitlist.ts`'s confirm takes
  the promo row first. Two transactions on the same booking could therefore
  deadlock on that pair; Postgres aborts one, which rolls the whole completion
  back and leaves the task `OPEN` - the same outcome as the compare-and-set
  fences above, and the shape needs a waitlist confirm and a review settle on
  one booking at the same instant to arise at all;
- **it is the SAME key the recompute's two other callers take** (the guest
  removal and the waitlist confirm), rather than a new key registered for one
  writer;
- **it is a row lock, not `pg_advisory_xact_lock(1)`**, and it is released at
  commit, which happens before the Stripe round trip - so the bounded-exception
  rule about provider calls inside long transactions is not engaged.

The new figures are RECOMPUTED from the strands rather than derived by applying
the settled amount, which matters here as well as in `INV-MOD-055`: the writer is
handed no settlement amount at all, so a reader does not have to check whether it
is the right one. Where the re-price DECLINES - no promo recompute, no booking
write, no row lock taken at all - the transaction is exactly as narrow as it was
before #3219. Until #4317 it declined for any surviving strand whose nights did
not read back as exact; since #4317 (review H1) it values those strands
(`INV-MOD-028`) and re-bases, taking the same row lock under the same key, and
declines only for a negative stored guest total, which the database forbids.

One more write joins the same transaction: a `BookingModification` row of type
`PRICE_REBASE`, the booking's own history record of the re-price. It is an insert
against the booking, takes no lock, and is only reached after the fenced
`updateMany` has claimed the change - so it cannot exist for a re-price that did
not commit. Since #3257 it is also skipped where the recomputed figures matched
the stored ones, which removes a write rather than adding one.

#### An edit review's completion takes lock(1) then the member's credit key, and its hand-backs (#3582, #3791)

**#3582 ADDS `lock(1)` TO AN EDIT REVIEW'S COMPLETION — INSIDE THE TRANSACTION,
AS ITS FIRST LOCK, AND NEVER ACROSS THE PROVIDER CALL.** The closure now posts
booking-ledger lines (the re-price's reversal and re-post, anchored on the
`PRICE_REBASE` row, and a share only where the ledger design's §5.3 says it
stands in), and a poster may post only for a booking already confirmed on the ledger
(`bookingHasConfirmationLines`). The settle asks that question under `lock(1)`;
a closure asking it without the key could see "not yet" while a first settle
does too, and both would post. So `resolveManualRefundTask` takes
`pg_advisory_xact_lock(1)` for an `EDIT_FINANCIAL_REVIEW` task (kinds that
joined later are in their own sections, a part-payment review's dismissal the
latest, ALP-1117), and:

- **first, and before the task is read**: only the task's `kind` is read
  unlocked (it is immutable for this kind; the one `kind` write,
  `late-capture-refund-hold.ts`, sets NULL to a late-capture kind). The task,
  booking and payment read that chooses the settlement route comes after the
  key (#3740), so the route is never picked from a snapshot a settle has since
  moved. Then the route choice, the claim, the payment-row allocation, the repair's guest and night row locks and
  the re-price's promo-row lock. That is the order every edit door takes the same
  resources in (global, then anything narrower — `INV-LOCK-002`), so it closes no
  cycle against them; the old guest/night-row-versus-promo-row shape against a
  waitlist confirm that holds `lock(1)` is now serialised by the key instead;
- **inside the transaction only**: the Stripe refund and the Xero leg run after
  the commit (`executeEditReviewSettlement`), so the bounded-exception rule about
  provider round trips is not engaged; the key is released at commit;
- **not a replacement for the claim**: two completions of one task queue on the
  key, and the second reads the task closed and is refused (409) before its
  claim (`edit-financial-review-races.realdb.test.ts`). The status-guarded
  `updateMany` still fences on `OPEN` for every kind, pinned with the lock
  mocked in `manual-refund-task.test.ts`. Legacy hand-back kinds take no key,
  exactly as before — **except an edit refund hand-back** (#3827,
  `INV-PAY-117`), an approved refund appeal's (`INV-PAY-118`) and a group
  organiser's (#4042, `INV-PAY-124`, which later joiners' claims grow under
  it), which take the same key first, decided from its immutable
  `kind` and `occurrenceKey`. Its completion moves the payment's
  `refundedAmountCents` and closes the task in one commit, and every edit,
  acceptance, paid cancel and by-hand edit-review refund (refused before its
  claim) reads those two separately to size a refund net of
  the cash already promised back (`refundableCashNetOfOpenHandBacks`); under
  `lock(1)` the completion cannot commit between the two reads. A reopen of
  one already holds `lock(1)` and is refused past that same net cash, and a
  refund appeal's approval reads ITS net cash (`INV-PAY-118`: every open
  hand-back, the late-cash credit and, #4124, the card refunds still owed,
  `refundAppealHandedBackParts`) under `lock(1)` and then the Payment row
  (#4124 review F2; see the #4104 section), so a cancellation hand-back's
  completion, which holds only that row, cannot land between its reads; it claims
  the request in that transaction, planning the card refund and raising the
  bank-transfer task for the rest there too, before its Stripe refund and Xero
  note (`PUT /api/admin/refund-requests/[id]#1`, `INV-LOCK-001`). ALP-921
  (`INV-PAY-130`): it writes its card refund's recovery row, with the frozen
  plan, in that same transaction after the claim, so from the commit every
  reader of the appeal ceiling under this key (a second approval, the reopen of
  a dismissed appeal or cancellation hand-back) counts the refund before Stripe
  answers. A row that cannot be written rolls the whole
  claim back with its task and debts, so the old release transaction (`#2`, the
  request back to PENDING and its OPEN task deleted) is retired. The Stripe call
  stays after the commit; the inline attempt then closes the row on the plan it
  sent or leaves it owed, as the cancellation's door does. #5877 review M2: the
  approval's `refund-request.approve` audit row is written in the claim's
  transaction too (`createAuditLog` on `tx`), so a crash before Stripe is asked
  leaves the approval audited; the member email still goes after the commit.
  The runner can claim the new row the moment it commits (`nextRetryAt` is the
  enqueue time): a same-key call racing the inline one still makes one refund,
  though the runner may spend an attempt and log a failure for a refund about
  to succeed - the trade-off the cancellation's row already accepts (#5877
  review L5; no delay is added).

**#3949 adds no key.** An edit's or an appeal's hand-back on a joiner the
organiser paid for by Internet Banking (`INV-PAY-137`) completes under the
`lock(1)` above and then the child's `Payment` row (`lockPaymentForRefundedTotal`),
taken in the route choice before it counts the payment's transactions and reads
the cap, and held to the mirror write (a refund-direction edit review takes the
same order):
global, then the row (`INV-LOCK-002`), the order every refunded-total writer
takes it in. The organiser cancel's per-child claim holds `lock(1)` and writes
the same row, so the two serialise on the global key. Its recovery replay
(`executeGroupSettlementRefundPlan`) holds no `lock(1)`, so it now takes that
`Payment` row before it reads whether the plan's share is written
(`readGroupChildMirrorForPlanReplay`): a completion holds the row before its
claim, so the replay reads the refunded total and the paid-back task together.
The organiser cancel freezes its plan outside the lock and claims each child
under `lock(1)` after it; a completion, and an edit's or appeal's raise of a
new hand-back to the organiser, each under its own `lock(1)`, is refused while
the group is CANCELLED and the child not yet claimed (`groupCancelInProgress`,
the child's status read under that lock), so the plan it froze cannot also be
paid by hand. Any price change of such a child - a price difference or a change fee,
each tested on its own - is refused the same way
(`refuseOrganiserBankChildPriceChangeInGroupCancel`), in
`applyPaymentAdjustments` and in the guest-add door, which settles itself, each
under the door's `lock(1)` with the booking re-read after it, so an
account-credit choice cannot pay the joiner either. The edit quote asks the
same function unlocked, as advice.
The replay plans nothing for a child the cancel did not claim.

**#3791 adds the per-member credit-ledger lock to that completion, after
`lock(1)`, the claim and the closure's re-price**, on the account-credit route
only where nothing was captured: the share goes back through
`giveBackAppliedCredit`, the clamp's own give-back, which takes
`lockMemberCreditLedger` itself. Global, then member-credit is the order every
edit door already takes them in, so it closes no cycle. Everything the amount
depends on is read after that key: the applied credit and the `Payment` mirror,
the deallocation fence (a PENDING deallocation refuses with the task OPEN, the
claim rolled back), the booking's status, the earlier reviews' re-prices and
settled shares (written under the same `lock(1)`), and on a cancelled booking
its restore row and frozen applied figure. The restore row is written under
`lock(1)` by every cancel and under the member key alone by the orphan-restore
backfill, so holding both keys excludes every writer of it. Its Xero
deallocation and credit notes are outbox rows committed with the ledger write
or queued after the commit; the worker calls Xero later, so no provider call
runs under either key (`edit-financial-review-races.realdb.test.ts` forces the
ledger-key interleaving).

**#3835 adds no key.** On a captured payment's card, bank-transfer hand-back
and minted-credit routes, a cancelled booking's share is netted from rows
written under `lock(1)` - the cancel's CANCELLED event, the sibling reviews'
claims, their refund debts, `BANK_REFUND` lines and minted credit - read under
the completion's own `lock(1)`: before the claim on the card and hand-back
routes, which plan, cap and record the netted figure there, and after the
re-price on the minted-credit route. The applied-credit part of that figure
goes back through `giveBackAppliedCredit` on every one of those routes, FIRST:
the full order is `lock(1)`, the claim, the per-member credit-ledger key, then
the `Payment` row (`applyLocalRefundAllocation`'s row lock on the hand-back,
the minted credit's allocation, the give-back's own mirror update). That is the
order the Xero inbound applied-credit repair takes the member key and the
`Payment` row in, so the two cannot deadlock; a review with no credit part
takes no member key at all. The card cap also counts the cancellation's and
earlier reviews' card refunds not yet made, leaving out one that FAILED for
good (a person settles it, and a hand refund already lowers the headroom). The Stripe call stays after the commit
(`edit-financial-review-captured-cancel.realdb.test.ts`).

Registered in `advisory-lock-guard.test.ts` as `resolveManualRefundTask#1`
(`INV-LOCK-002`). The four edit doors and the batch path post their own lines
under the `lock(1)` they already take first; no other writer changes.

#### When the promo row lock is taken, and the booking's payment re-read (#3257, #3194)

**#3257 WIDENS WHEN THAT PROMO ROW LOCK IS TAKEN, AND CHANGES NOTHING ELSE ABOUT
IT.** The re-price used to be invoked only from the night-price repair, so only a
closure that repaired a strand reached `recalculateBookingPromo`. The trigger is
now the review CLOSING, so EVERY closure of an `EDIT_FINANCIAL_REVIEW` task on a
booking carrying a promotion takes that row lock - including a DISMISSAL, which
took none of it before. Same key, same single advisory tier, same lodge -> promo
row order, same deadlock shape against a waitlist confirm; more closures reach
it. The decline above is what keeps the widening bounded: a closure whose strands
cannot be reconciled still takes no promo row lock at all, because the recompute
is never called.

**#3194 ADDS A READ TO THAT SAME LOCKLESS TRANSACTION AND STILL NO KEY.** Where
the task carries no `paymentId` of its own — a review parked before the member
paid — the route decision re-reads the BOOKING's payment on the caller's
transaction and routes on that, so a card payment made while the review was open
is refunded to the card rather than turned into account credit. It composes no
tier: it writes nothing, backfills nothing and takes no key, so it can neither
deadlock against another writer nor produce a second refund. A capture committing
between that read and the claim is the same benign race the section above
describes — the completion simply sees the pre-capture snapshot and routes to
account credit, which is the answer it gave before this change; the anchor-taken
refusal still prevents a second credit on the same `BookingModification`. The
opposite ordering cannot arise: routing to the card at all requires the capture to
have been visible already.

#### Reopening a dismissed edit review takes lock(1) (#3498)

**#3498 ADDS THE ONE TRANSITION ON THIS TABLE THAT DOES TAKE
`pg_advisory_xact_lock(1)`.** An officer may put a DISMISSED money task back on
the queue (`reopenManualRefundTask`, owner decision D2), except an
`EDIT_FINANCIAL_REVIEW`, which #4343 refuses before the claim. Every paragraph
above argues that a closure needs no advisory key; the reopen is not its mirror
image. `DISMISSED -> OPEN` puts a settled money question back in the global
cohort, so it serialises with cancel, capture and refund. Its first reason, that
a reopened edit review re-armed the pending-review fence against edits in
flight, went with the fence (#4344 wave C2).

So the reopen takes `pg_advisory_xact_lock(1)` as its first statement, before it
reads the row. **#5197:** the same core (`reopenInTransaction#1`) serves a late
win's reopen of a dispute-loss hand-back (`reopenHandBackAfterLateWin`, every
wait bounded by `lock_timeout`). A dispute-loss hand-back, either caller's,
takes its booking row (`lockBookingRowForOwnerRead`) right after the task
read, re-reads the task, then takes its Payment row and re-reads the disputes:
the order of its Dismiss and Reduce (`lock(1)`, booking row, Payment row).
**#5480:** every journal hand-back takes that booking row the same way, since
any one's restored R05 reads its debtor under it; an appeal's then takes its
Payment row for the ceiling, the completion's order. **ALP-907:** a
cancellation's own hand-back on a payment that took money reads the appeal's
ceiling and a superseded capture's hold-back under the Payment row its
dispute-loss branch already took, before the claim: no new acquisition. Past
that ceiling it goes back for the ceiling (owner decision, 18 Dec 2026;
refused only at 0, and always at the late-win door): the reduced amount is
written by the same status-guarded claim, and its debt is restored, or lowered
(`lowerReopenedHandBackObligation`, which re-takes the Payment row the restore
just took), only after that claim wins. **ALP-1004:** an edit's hand-back is
capped by `editHandBackCashCeiling`, which nets the card refunds the payment
still owes, and past it is refused, never reopened for less. Every journal edit
hand-back already holds its Payment row from the dispute-loss branch
(`isDisputeLossHandBack` covers them all), so `reopenCashCeiling` takes it a
second time (`lockPaymentForRefundedTotal`, re-entrant) before reading the
payment afresh: kept as a defence in case that condition is ever narrowed.
**ALP-1062:** on a cancelled booking it reads the appeal's ceiling instead,
which nets the cancel's own open hand-back, under that same Payment row: no new
acquisition. **ALP-1034:** a dismissed bank refund to re-confirm (`INV-ADDPAY-042`) is capped
the same way. It is no journal hand-back, so it takes no booking row: the
Payment row `reopenCashCeiling` takes after `lock(1)` is its only row lock, and
adds no edge beyond the edit reopen's. A
reopened hand-back's restored R05 reads its debtor under that booking row, so
the reopen never adds a Payment → booking edge, and it takes the booking row
before its audit row's
Member key share, as member merge (which never waits for a Payment row, #4823)
orders them. **The bounded-exception rule that keeps the closure path key-free
has nothing to apply to here**: the reopen calls no provider, sends no email,
writes no allocation and re-prices nothing — the transaction reads, takes the
row locks above, runs one status-fenced `updateMany`, restores or lowers the
debt and writes one audit row, all local. One advisory key (`lock(1)`),
composing with no narrower tier, so `INV-LOCK-002`'s global -> lodge -> member
order is satisfied trivially and no cycle is reachable. Registered as
`reopenInTransaction#1` in `advisory-lock-guard.test.ts`.

**#4343's headline re-base** (`editReviewHeadlineRebase#1`) takes the same global
key first, re-reads the booking, and compare-and-sets the four money columns
through the closure's re-base. It calls no provider and takes no lodge key. A
booking that moved under the lock loses the compare-and-set and is listed.

The status-fenced `updateMany` stays and still carries the two-officers case: the
key serialises them, and the fence is what tells the loser the row moved instead
of writing over the winner. The window the key closes is the one no fence on this
row could see, because the racing writer is not touching this row at all.

#### Refund and charge key scopes, and two officers settling shares (#3170)

**The Stripe key and the recovery key are scoped to the TASK, not to the
`BookingModification`.** Owner decision D-3032-1 settles a review against the
ORIGINAL edit's modification row, and one edit could raise TWO review tasks — two
unpriceable strands, one modification row (no edit raises one since #4317). A modification-scoped Stripe prefix
would give two same-amount refunds identical per-slice keys, so Stripe would
answer the second with the FIRST refund and the caller would take the replayed id
as success; a modification-scoped recovery key would let the two tasks upsert one
another's row, and that upsert overwrites `amountCents` and `stripeKeyPrefix`.

**#3170's CHARGE keys are scoped the OTHER way — to the `BookingModification` —
and that is not a contradiction, it is the same question answered about a
different object.** A refund is money already SENT, so two refunds of one edit are
two movements that must never converge; a charge is a REQUEST the member still has
to act on, and the owner's 30 Aug 2026 decision on #3170 is that one edit raises
exactly one of those, for the total of its shares. Two requests lose money without
any race at all: minting an additional PaymentIntent queues every other
outstanding `ADDITIONAL` transaction on that payment for cancellation, and
`reconcilePaymentAggregates` carries a single `additionalAmountCents` rather than
a sum. So a later share RAISES the existing intent's amount instead of minting,
and both the Stripe key and the recovery key name the edit.

**Two officers settling two shares at once is made safe by DERIVATION plus a
single-flight CLAIM on the raise, not by a lock** — which matters here because this
path still holds none, for the reason above. The combined total is summed from the
settled task rows (`sumEditReviewChargeSharesCents`) at execution time, after the
caller's transaction has committed, so:

- **no double count** — each task contributes exactly once, from the row its own
  status-fenced claim wrote, and never as an increment of a running figure;
- **no lost share** — whichever completion commits LAST necessarily reads after
  both commits, so at least one run always derives the true total, and the raise
  claim below is what makes that total the one ASKED FOR;
- **a stale replay cannot lower a live ask** — a settled share is terminal, so the
  derived total only ever grows and a smaller figure is always the older answer,
  and the write REFUSES TO LOWER the recorded request. Since #3371 a balance
  carried in from another edit is stored apart from that sum
  ([`INV-PAY-098`](invariants/payment-and-settlement.md)) precisely so the sum
  stays monotone; folding it in would make the figure fall when the member paid,
  and repairing that would need the lock this path may not hold.

#### The charge raise is single-flight per edit (#3402)

**The refusal to lower orders nothing between two CONCURRENT runs, so since #3402
the raise is single-flight per edit**
([`INV-PAY-112`](invariants/payment-and-settlement.md)). Before it,
`syncEditFinancialReviewChargeRequest` read the `ADDITIONAL` row, compared in
application code, called Stripe and upserted: two runs each deriving a figure ABOVE
the stored one both proceeded, and the provider amount and the row settled on
whichever LANDED last — shares of $60 and $100 against a stored $50 could end at
$60, the second officer's $40 never asked for and nothing recording it. A
`where amountCents < raised` predicate is no repair: both runs pass it, and the
money has moved at Stripe before the row is written, so the row and the intent
would disagree instead.

So the claim is taken BEFORE the provider call, on `EditReviewChargeRaiseClaim`
(one row per `BookingModification`, `edit-financial-review-charge-raise-claim.ts`):

1. **claim** — a guarded `updateMany` writes a fresh opaque token only where no
   live token is held. Under READ COMMITTED a concurrent second claim re-checks
   that predicate against the winner's committed row and matches nothing, so
   exactly one run proceeds;
2. **record the intent** — the amount about to be asked for is written under the
   EXACT token, renewing the lease; no row means the lease was taken over, and the
   run makes no provider call;
3. **call Stripe** — update, currency re-issue, or the first mint (which is under
   the claim too: two first shares would otherwise mint two intents under two
   amount keys, each superseding the other);
4. **write the row** — on the raise (`paymentIntents.update`) from Stripe's
   answer (`amount` on the returned intent), not from the figure asked for; a
   currency re-issue and a first mint write the amount they REQUESTED, which their
   amount-carrying keys make the amount a replayed key returns. The raise writes
   AMOUNTS ONLY, through `writeRaisedAdditionalRequestAmount`, and only onto a
   live (not withdrawn) ADDITIONAL row that is not captured: a
   `payment_intent.succeeded` webhook landing between Stripe accepting the new
   amount and this write is not reverted to PENDING, and the run reports
   `already-paid` (the member paid the new amount). A declined card's FAILED row
   KEEPS FAILED when raised (the old upsert reset it to PENDING): FAILED is the
   ledger's still-owed shape, which chasing and the outstanding-ask readers treat
   like PENDING, and the intent behind it stays payable. A row an officer
   withdrew in that window (#3528) is not written and the run defers;
5. **release** by exact token, then **re-derive**: a run that lost the claim
   committed its share before trying to claim, which was before this release, so
   this read sees it and the holder raises again (up to three passes). After
   `already-paid` it looks again ONLY when the edit's recovery row is dead
   (terminal FAILED): otherwise the deferring share armed that row, and its
   replay writes the share's `ask-closed` audit — looking here too wrote it
   twice. A paid request that already covers every settled share is reported
   `already-paid` with no audit at all, since nothing is uncollected. A
   release that finds the lease already taken over AFTER a provider call is logged
   at error level and reported `deferred`, never `raised`: this run's absolute
   amount may have landed after its successor's.

A run that loses the claim calls no provider, arms the edit's ONE recovery row
(the backstop if the holder dies) and returns `deferred`, which the recovery replay
cannot close (`EDIT_REVIEW_CHARGE_OUTCOME_CLOSES_REPLAY` in
`edit-financial-review-charge-recovery.ts`, one entry per outcome, so
a new outcome is a type error). A raise Stripe REFUSES throws with nothing
written, so the row still equals the unchanged intent; the claim is released and
`executeEditReviewCharge` or the replay makes the debt durable.

**Arming the recovery row is one helper, and it re-arms.** The deferral, the
unminted arm and `executeEditReviewCharge`'s refusal catch all call
`enqueueEditFinancialReviewChargeRecovery`. The shared enqueue's update branch
leaves `status` alone, so before this an edit whose one row an earlier replay had
closed SUCCEEDED - routine once the claim exists, because every resolved race
creates the row and its replay finds the holder already raised - wrote nothing
that would ever run, and a later deferred or refused share was lost. The helper
reopens a SUCCEEDED row (PENDING, due now, attempts reset) and never a PROCESSING
one, which a second worker could then claim; on a PROCESSING row it moves only
`nextRetryAt` — BEFORE reopening, an order under which no interleaving with a
replay's close leaves the row unarmed — and the replay's close is fenced on the
`nextRetryAt` it claimed with, so a share deferred onto a running replay - after
its last re-derivation - hands the row back to PENDING instead of being closed
with it. The close and the hand-back are also fenced on the attempt's
`processingStartedAt` (the stale-worker reaper's own fence), so a worker reaped
and re-claimed while stalled can neither close nor reset its successor's live
claim. A terminal FAILED
row is not reopened: its death handed the edit to the booking-vs-Xero repair pass
and withdrew the live ask (`INV-PAY-057`), and a fresh card request on top would be
the two-instrument state that rule removes. A share that arrives after that is the
repair pass's to find, as before #3402.

**It is a lease, not a lock.** Every claim statement autocommits; no advisory key
is taken and nothing is held across the provider call, so it cannot join a
wait-for cycle and `INV-LOCK-001`/`002`/`003` are untouched. A dead holder's token
ages out after `EDIT_REVIEW_CHARGE_RAISE_LEASE_MS` and the next run takes it over —
safe because the derived total only grows and a raise is an absolute amount.
**Stated limits:**

- a holder still ALIVE past the lease could land an older, smaller amount after
  its successor. The Stripe client's defaults bound a live holder at a few minutes
  per call, but its timeout is a socket-inactivity timeout and a paused process is
  bounded by nothing. The holder now NOTICES (its release fails, and it defers to
  the recovery row instead of reporting `raised`), but nothing prevents the late
  write itself;
- a crash after Stripe accepted but before the row was written leaves the row
  behind the intent until the next run for that edit, as before #3402;
- the lease is measured on each instance's own clock: `claimedAt` is written by
  the holder's `new Date()` and judged by the claimant's, so clock skew between
  instances lengthens or shortens it. The lease dwarfs ordinary NTP skew; a much
  shorter lease would want the database's `now()` instead;
- the replay's close fence compares a millisecond timestamp, so a share armed in
  the same millisecond as the claimed row's retry time would not be noticed —
  unreachable in practice, since a claim and a Stripe round trip sit between them;
- while the previous colour drains after deploy, its syncs take no claim and arm
  the recovery row the old way, so the pre-existing race persists for the drain
  only, never wider. Proven against
real PostgreSQL by `edit-financial-review-charge-raise-claim.realdb.test.ts`, which forces
the $60/$100 interleaving through the real sync.

The contrast is instructive and it is one paragraph down: the refund leg's
`applyLocalRefundAllocation` on this same lockless path IS a real compare-and-set,
because there the write is the whole movement and no provider round trip sits in
front of it. The charge leg cannot be one, because Stripe moves first — which is
why its claim is taken before the call rather than on the write.

The recovery replay is the same function, so a crash between the commit and the
Stripe call costs a delay rather than a share: the row's stored `amountCents` is
advisory and the replay re-derives. A review-charge recovery operation is
therefore routed AWAY from the ordinary additional-intent worker, whose "a newer
additional supersedes this one" check would otherwise see the request this very
edit already minted and complete having minted nothing.

#### The refunded total: a safe write and one lock order (#3640)

**The lockless path also needed one WRITE made safe.**
`applyLocalRefundAllocation` computes an ABSOLUTE `refundedAmountCents` from a
value it read a moment earlier, so two writers on one `PaymentTransaction`
silently lose an update and OVERSTATE the refundable headroom. Until #3032 every
caller either held `lock(1)` or ran only on a CANCELLED booking, so no two could
race; a review completion is neither — it allocates against a LIVE booking with
no lock, and while the fence keeps most concurrent edits off that booking, a
consent-authority guest removal is exempt (owner decision D-14) and does move
money. The write is now a compare-and-set on the exact value the slice was
computed from, the same status-guarded-claim idiom used everywhere else here: it
CANNOT lose the update. The completion maps the refusal to a 409 with its
transaction rolled back and its task still `OPEN`.

**#3640 corrected two things this paragraph used to claim.** A caller under
`lock(1)` CAN see the guard fire: the Stripe card-refund writers (the
`charge.refunded` sync, the superseded-payment recovery) take no advisory lock,
so a dashboard refund can move a row under booking-cancel's credit disposition.
And a single-shot refusal there rolled a member's cancel back with a 500. So the
allocation now goes through the one compare-and-set every write of the column
uses (`compareAndSetRefundedAmount` in `payment-transactions.ts`): it re-reads
and re-checks headroom on each attempt, absorbs a concurrent move that leaves
room, and throws `RefundAllocationRacedError` only when the headroom is gone.

The card-refund writer itself (`INV-PAY-103`) runs one interactive transaction
per call through `withStoreTransaction`: the `Payment` row locked first
(`lockPaymentForRefundedTotal`, `SELECT 1 ... FOR NO KEY UPDATE`), then
`PaymentRefund` rows inserted with `ON CONFLICT DO NOTHING` in refund-id order,
then the transaction row's compare-and-set, then the `Payment` aggregate and its
booking-ledger lines. No provider call runs inside it. A failed refund's floor
(#4280, #4488, `INV-PAY-141`) reads the payment's card refund bank records - its
"Paid another way" closes and completed card refund shortfalls
(`readCardRefundBankCashByPayment`) - on that same client, under the `Payment`
row. The close takes `lock(1)`, then that row, before it writes its record. A
shortfall's completion takes `lock(1)`, then the booking row, then that row
while it chooses its route (`cardShortfallSettlement`; a capacity race's again
in `capacityRaceChargeForHandBack`), all before its claim; it takes no member
key, since a shortfall gives nothing back as credit. So the writer sees either
whole or waits for it. No key, order or registry entry is added. Proved in both
orders by `card-refund-reversal-bank-cash-floor.realdb.test.ts` (closes) and by
`card-refund-reversal-shortfall-floor.realdb.test.ts`, for a cancel's bank part
and for a capacity race's part to check against its late dashboard refund
(#5344).

**One order for the refunded total: `Payment` row, then refund rows, then
transaction rows** — and, in a transaction that also takes the per-member
credit-ledger key, that key before the `Payment` row (#3792, below). Every writer that holds more than one of them takes the
`Payment` row first through `lockPaymentForRefundedTotal`: the card-refund
writer, `applyLocalRefundAllocation` (joining the caller's transaction), and the
paid-path cancel claim, right after its lodge capacity lock and before #3643's
part-payment recognition, its eligibility re-check and the #1491 fold. The claim
then re-reads the `Payment` row under that lock (#3793): the card-refund writers
take no advisory lock, so the payment read with the booking under `lock(1)` can
already miss a dashboard refund, so that read takes only the payment's id;
every figure the refund is tiered off, and the refund method an internet
banking payment forces, comes from the re-read. Proved by
`paid-cancel-refunded-total-race.realdb.test.ts`. The first version of this
writer took the transaction row and then the
`Payment` row (its aggregate), while a cancel with an unpaid top-up takes the
`Payment` row (failing the top-up) and then the transaction row (its credit
allocation): a deadlock, proved and closed by
`card-refund-mirror-races.realdb.test.ts`. `NO KEY` strength, so a refund
insert's foreign-key check (`FOR KEY SHARE`) on the same payment is not blocked.

#### A voided note on a payment with no proof of capture (#3911)

`INV-PAY-126`, `INV-LOCK-002`. The inbound recount
(`repairRefundedPaymentBusinessState`) otherwise takes no advisory lock: it
claims the row as read, under the `Payment` row when it re-reads a note
(#4288) or lowers a bank-transfer total (#5561, below). One decision takes
`lock(1)`: a bank-transfer payment whose
refunded total falls to nothing with no proof of capture (`unrefundedStatus`
names no status: a group joiner the organiser paid for, or a payment with no
payment record showing capture). `decideUnprovenUnrefund` (`unproven-unrefund.ts`) runs one
short transaction (`LOCK1_HOLDER_TRANSACTION_BUDGET`):

1. global `lock(1)`, then the `Payment` row (`lockPaymentForRefundedTotal`):
   the order every `lock(1)` holder that writes a `Payment` takes them;
2. the synced note's own rows on the payment re-read (#4288), as the
   recount's ordinary transaction does; stopped counting, nothing is written
   ("recount");
3. the claim: the payment re-read as the recount read it (status, totals,
   `updatedAt`), with its booking's `organiserSettled` and parent link; gone,
   nothing is written ("lost", the recount's one retry decides again);
4. the capture rule asked again on what the locks hold; a different answer
   (a receipt captured meanwhile) is "lost" too;
5. for a joiner, the organiser's combined `GroupBookingSettlement` status
   (`organiserHasPaidSettlement`);
6. one `updateMany` through the claim: SUCCEEDED for a joiner whose
   settlement is paid, otherwise the refunded figure alone;
7. a status left: the officer's audit row
   (`xero.payment.paid-status-unconfirmed`, one per episode: the payment, the
   reason, the status left and the payment's `updatedAt` read after step 6)
   read and, the first time, written. Only this transaction writes it, under
   the `Payment` row lock, so two recounts cannot both write it, and a lost
   claim writes none.

Counterparts: the group settle, its reaper's release, a group hand-back,
cancel and capture all take `lock(1)` before they write a settlement or a
`Payment`, so the settlement read in step 5 cannot change before the write
commits, and a `Payment` write they made first fails the claim. The note's
status write, its allocation writes and removals, the outbound completion of
its own allocation and the card-refund writer take `Payment` rows without
`lock(1)`; they queue behind this transaction or move `updatedAt` first,
which the claim sees. The first four cannot take `lock(1)` after the row, so a
payment they leave with no proof of capture is handed to a recount after
their commit (the sync's, or one with no note for the outbound completion),
which decides it here. No provider call, money formatting or email runs
inside: the email (`bank-transfer-paid-status-unconfirmed`) is returned only
when step 7 wrote the row, and sent after the whole recount. A held payment
re-enters this transaction on each later recount (its refunded status with
nothing refunded asks for SUCCEEDED again) and writes nothing. No new key. The
site is
registered as `decideUnprovenUnrefund#1` (`advisory-lock-guard.test.ts`,
`INV-LOCK-003`), which also pins the order above. Proved, with a settlement
handed back or settled and a receipt recorded while the decision waits on
`lock(1)`, by `voided-note-unproven-unrefund.realdb.test.ts`.

#### Ledger-row writers take the Payment row first (#4217)

**#4217: every ledger-row writer that holds a row while it waits for the
`Payment` row now takes the `Payment` row first, and so does the rebuild.**
Until #4217 this paragraph said the capture webhooks wrote one row per
autocommit statement and so could not join a cycle. That stopped being enough.
`reconcilePaymentAggregates` read a payment's rows and reached the `Payment` row
only at its update. So it could read, queue on that row behind a refund writer,
and then write totals from rows that writer had since changed: the refunded
total stopped matching the detail (a #4162 unwind, an allocation or a card
refund lost from it). And the five writers that end in it wrote their row
first, the reverse of the order above. A settle re-recording a captured charge
under `lock(1)` and a card refund on that charge deadlocked (40P01, measured on
the pre-#4217 code). Now:

- `reconcilePaymentAggregates` locks the `Payment` row before it reads. Inside
  a writer that already holds it, the re-lock is granted at once. For a paid
  bank transfer it then reads which invoice corrections the payment's Xero links
  count (ALP-1068, `INV-PAY-126`, `readRecountedRefundedTotal`): plain reads after
  the caller's last lock, with no `FOR UPDATE`, new key or provider call, so
  nothing new waits. One read ends it when no live note link could reach the
  payment, which is most transfers; otherwise it makes 20 to 30. When nothing
  matches, that read tests every live note allocation the club has, because an
  allocation names its invoice only in unindexed `metadata`: it grows with the
  club's history, one row per note applied to an invoice. The syncs that change
  what a correction counts take the same `Payment` row before they write, so
  whichever commits second decides on what the first left.
  `recounted-refunded-total.realdb.test.ts` drives a void against a card ask in
  both orders, each held open while the other queues. Two writes do not take it:
  - the Xero booking repair backfills a missing note link
    (`xero-booking-repair-passes.ts`) with no `Payment` lock and no recount. That
    note's next sync counts it, and so does the payment's next recount;
  - an edit's note applied to **another** booking's invoice: its status write
    locks the payments its allocations name, not the edit's own. The same sync
    then recounts the edit's own payment, under that payment's row.

  It locks no second payment: the leftover of a note split over two
  bookings' invoices moves at the other payment's own next recount or note sync.
- A counted correction goes onto the rows (`foldMirrorRefundIntoLedger`) only in
  a transaction that leaves, or finds, the booking `CANCELLED`, under `lock(1)`
  and the `Payment` row it already holds: the paid cancel, the group cancel's
  child refund, the cancel of a bank transfer already refunded in full, and cash
  settled for an organisation's booking, either already cancelled or cancelled by
  that settle because its beds are gone (`foldCorrectionBesideHandBack` for
  both, called by the one writer of their hand-back task,
  `handBackOrganisationLateCash`, which takes no lock of its own: ALP-1111). The third folds after its status claim is
  won, because a lost claim returns without rolling back, and before it retires
  the card ask, whose recount already reads the booking as cancelled.
- `upsertPaymentIntentTransaction`, `writeRaisedAdditionalRequestAmount`,
  `recordInternetBankingPaymentTransaction`,
  `markPaymentIntentTransactionSucceeded` and
  `markPaymentIntentTransactionFailed` lock it before their first row write,
  each in the caller's transaction or a short one of its own
  (`withStoreTransaction`). The two `mark…` writers first learn the payment by
  a pure read (the intent's row, or the `Payment` pointer), then lock it and
  re-read, so a pre-ledger payment's backfill runs only under the lock.
  Mark-failed's "not captured" check is a status-guarded `updateMany`.
- An intent's row never moves payment. The upsert's row write
  (`writePaymentIntentTransaction`) matches only the locked payment's row and
  refuses one the intent has on another payment; the saved-card settle and the
  `mark…` writers' re-read refuse it the same way
  (`IntentLedgerRowOnAnotherPaymentError`), before any write. A move would
  change one payment's rows under the other payment's lock. The recovery
  runner ends an additional-intent recovery refused this way at once, as it
  does an attribution conflict: every retry would meet the same row.
- Three writers that write a row before they reach the rebuild take it first
  too: the price reduction's retire (#3954 above), the saved-card attempt's
  settle (`settleSavedCardChargeAttempt`, inside its release transaction), and
  the Stripe settle (`settleBookingPaymentInTransaction`, straight after its
  `Payment` upsert, before the ledger lookup that may backfill). On the root
  client the saved-card settle runs in a short transaction of its own, so a
  unique violation there rolls it back whole and it runs once more. The
  webhook's adoption of a lost-answer attempt row is that settle (#4646), with
  its row write also claimed on "still no intent" under the payment lock: of
  two adoptions (by key and by metadata), or an adoption and the charging
  code's own settle, one writes, and the loser writes and reconciles nothing.
  It adds no lock.
- The Internet Banking settle (#4094) takes it after `lock(1)`, the lodge key
  and the member key, and re-reads the payment's figures under it; its rows are
  read under it. Its figure logic (#3979, `INV-PAY-126`) is unchanged, except
  that a keep sets the payment's whole refunded total its links record, read
  plainly under the `Payment` row (`decideLinkedRefundedTotalCents`, with the
  bank-transfer floor; #4449, replacing #4095's increment). A floor alert it
  owes is written as a marker in its own transaction and sent after its commit
  by a claim on that marker (#5289 F, `kept-settle-floor-alert.ts`, sent by `owed-marker-alerts.ts`: no lock, one
  conditional write), so a replay or the inbound cron sends one a stopped
  process never sent, exactly once. The credit-note allocation write and the
  outbound completion of a note's own allocation that would race it take the
  same row first (#4449, #5289 B, below), so whichever commits second counts
  the correction, and its links and the total commit together: a writer queued
  on `lock(1)` never reads one without the other. After it commits, outside
  every lock, a keep or a replay with an applied correction still triggers the
  inbound recount, which takes no advisory lock
  (`repairRefundedPaymentBusinessState`, no note of its own) as a backstop,
  whose claim on the row as read loses to any writer in between; it adds no
  key. Both run only when exactly one payment matches the invoice
  (`matchedPayments === 1`): otherwise no payment's share of a correction is
  known, and neither counts one.
- A cancellation hand-back's completion decides whether its Xero note stands
  on its own task (#4287, `INV-ADDPAY-043`,
  `cancellationHandBackNotedOnItsOwnRecord`) only after its allocation has
  taken the `Payment` row, on the same transaction, and relies on that lock:
  a second completion on the payment reads the first's committed note row, so
  two hand-backs never both take the canonical route. It adds no key.
- A card refund's own Xero note on a bank transfer (#4312, `INV-ADDPAY-047`)
  takes no lock and needs none: its writers queue it after the refund's ledger
  write has committed under the `Payment` row (`recordStripeRefundsAgainstTransaction`,
  whose order is unchanged; it only reports which refunds it newly counted), and
  never write the `Payment` row. Two writers asking for one refund at once
  build one key (`cardRefundNoteKey`) and collide on the outbox's partial
  unique index on an active correlation key, so one row stands. It adds no key.
  The mark that pairs a re-send with its failures (`madeRefundId`, round 8) is
  one compare-and-set on the recovery row's `allocationPlan`, no lock: the
  runner's (`markResentSlices`) on the plan its attempt sent from,
  `charge.refunded`'s on a dead row (`pairResendRecordedFirst`) on the plan,
  status and attempts it read, and the resend preflight's slice-evidence mark
  (`checkCardRefundResend`, #4510, `INV-PAY-147`) on the stored plan it read
  (a later charge's on the plan it just wrote), `PROCESSING` and the claim's
  `processingStartedAt`, after its provider read and ledger write; a lost
  preflight write sends nothing. Any plan written in between (a re-plan, a
  refusal's move, another mark) fails it; a refusal's move stays fenced on
  the holder's attempt. The preflight's mark holds the `Payment` row (#5535),
  like the failed-later re-plan (#4104) and the mark "Nothing left owed" writes
  with its close. The runner's and `charge.refunded`'s never take it, so that
  lock does not order those two against "Paid another way"'s owed read. The
  close's claim carries the plan it read that
  figure from (`onPlanWhere`): a mark landing between the read and the claim
  fails the claim with its "changed while you were closing it" 409. That claim
  also names on the plan the refunds it counted (`countedAtClose`, ALP-1203),
  which changes the plan a slower mark is fenced on. So a mark that loses to
  the claim reads the row again and is written on the closed row's plan alone,
  by a second compare-and-set: `charge.refunded`'s
  (`markClosedRowAfterLostWrite`), and the runner's (`markOnceBankClosed`)
  only where the close changed nothing else. Any other lost write is logged.
- The waiting ask's recovery row comes after the `Payment` row too (#4217
  review). A reduction that gives credit back has written the `Payment` row
  before its retire closes the recovery; the runner's claim hold
  (`holdAdditionalIntentRecoveryClaim`) and the re-issue door
  (`writeAskUnderDoorRecovery`) used to take the recovery row and then the
  `Payment` row, a deadlock. Both now lock the `Payment` row first, the retire
  locks it before its recovery close, and an increase's fold-close
  (`foldWaitingAsks`) before the recoveries it folds. That is also the
  #4104 order (`Payment` row, then the `PaymentRecoveryOperation`).
- The manual-payment reversal (`reverseManualBookingPayment`) takes it straight
  after `lock(1)` and the lodge key, before its guards read the payment and
  before it deletes the stale asks' cancellation and refund recovery rows. It
  used to delete those rows first and reach the `Payment` row only at its own
  write, while the claim hold takes the `Payment` row and then upserts the same
  cancellation rows: a deadlock. Its last write is its `BookingEvent` marker,
  one un-swallowed insert dated after the locks (ALP-948), so the marker commits
  or rolls back with the reversal; it takes no key of its own.
- The superseded-intent hand-off (`handoffSucceededSupersededIntentToRefund`,
  #4320) re-claims its cancel row, marks the capture SUCCEEDED
  (`markSupersededTransactionSucceeded`) and rebuilds in one transaction, the
  `Payment` row first, then the recovery row, then the transaction row. The
  reversal holds that `Payment` row from its "no settled Stripe transaction"
  check to its commit, so the two serialise: a hand-off that commits first
  makes the reversal refuse, and one that waits finds its row withdrawn and
  claims nothing. As separate statements the flip could land after that check,
  and the member was charged and refunded on a booking left unpaid. No provider
  call runs inside; its callers all run outside any transaction.
- The reversal re-arms a cancellation it leaves standing that the runner will
  not finish (`rearmDeadIntentCancellations`, #4320), including one a worker
  holds PROCESSING on its last attempt, mid-Stripe-call and holding no lock.
  That worker cannot undo the re-arm: its failure write is fenced on the
  attempt it claimed (`attempts`, with `processingStartedAt` set), which the
  re-arm reset; its success write closes the row, which is true; its hand-off
  re-claims the PENDING row through the same status-fenced claim the webhook's
  uses (only the webhook's adds an attempt), and queues the refund by key.
- A writer that reaches only the rebuild, such as the superseded refund's own
  late flip in `processRefundSupersededPaymentOperation` (an autocommit row
  write, then the root-client rebuild), is covered by the rebuild's own lock.
- Some writers need no lock because each of their statements autocommits, so
  they never hold a row while they wait for another:
  `markSupersededTransactionFailed` in `payment-recovery.ts` (before its
  rebuild), and `markSupersededTransactionSucceeded` outside the hand-off
  above, the attempt's
  FAILED and PROCESSING flips in `saved-card-charge-request.ts`, the retired
  card's ledger clear in `saved-card-charge-failure.ts`, and the invoice stamp
  in `xero-booking-invoices.ts`. `beginSavedCardChargeAttempt` writes attempt
  rows inside its claim transaction but never reaches the `Payment` row after
  them, so it holds rows without waiting on that one.
- Callers of `findPaymentTransactionByIntentId` outside a ledger writer (the
  webhook handlers and the confirm routes, among others) can still backfill
  rows outside the lock, but only for a payment from before the ledger
  existed. A backfill inserts new rows in autocommit statements and holds
  nothing while it waits. Routing them through the pure lookup would drop the
  row they read for such a payment. The Stripe settle's own lookup runs under
  the lock.

The order is `lock(1)` where held, then the lodge key, then the member
credit-ledger key, then the `Payment` row, then refund rows, recovery rows and
transaction rows (`INV-LOCK-001`, `INV-LOCK-002`). Every writer that holds two
of those last rows and then waits holds the `Payment` row first, so their order
beneath it cannot form a cycle: two of them on one payment queue on the
`Payment` row (`beginSavedCardChargeAttempt` holds attempt rows but never waits
after them). No
advisory key and no row-lock statement was added: every site calls
`lockPaymentForRefundedTotal`. Every holder of the `Payment` row was checked
for a row it takes after it that a writer above already held. The retire, the
saved-card settle, the claim hold, the re-issue door, the fold-close and the
manual-payment reversal were those writers, and they now lock first; the
superseded hand-off joined them in #4320.

`payment-lock-before-rebuild.realdb.test.ts` proves it with seven forced
interleavings. Races 1 to 5 each fail on the pre-#4217 code; the third stands
in for the settle (an upsert under `lock(1)`, the settle's write, not the whole
`markBookingPaymentSucceeded`). Race 6 is the cost below, and race 7 is the
manual-payment reversal against the claim hold's shape. The two reduction
races in `additional-ask-reduction.realdb.test.ts` cover the capture webhook,
and the credit give-back against the real runner's claim hold.
`payment-lock-before-rebuild.test.ts` pins the lock as each writer's first
statement. The hand-off against the real reversal is proved in
`manual-reversal-retrying-cancel.realdb.test.ts` (a capture landing while the
reversal holds the `Payment` row settles the booking, never refunded), and its
lock order in `payment-recovery.test.ts`.

**The cost: P2028 and Stripe's retry.** These writers were autocommit before
#3640 and #4217, so they now carry Prisma's interactive-transaction limits (2 s
to start, 5 s to finish). A webhook queued behind a long holder of the
`Payment` row, such as a paid cancel's claim or an edit's settlement, can time
out (P2028). It is loud and rolled back whole: the suite's sixth race proves
the capture writes nothing and its retry records it. It is answered 500 and
retried by Stripe; a door's own write that times out is an error its user
retries. The trade is deliberate, as on #3640: a loud retry rather than a
refunded total that silently disagrees with its detail.

`src/lib/__tests__/edit-financial-review-races.realdb.test.ts` proves both halves
against a real server, forcing the interleaving with a third connection rather
than hoping for it: two concurrent applies of one occurrence queue on `lock(1)`
and raise exactly one task, and two concurrent completions queue on the task ROW
and issue exactly one credit.

#### One read inside the booking-edit lock envelope

**Retired by #4344 wave C2.** The pending-review fence (#3032) was a `findFirst`
on the caller's `tx` inside the booking-edit lock envelope, taking no key of its
own, in the batch, date, guest-removal and guest-add doors, the acceptance
re-price and the `modify-quote` preview. Once #4343's clean-up left no OPEN
`EDIT_FINANCIAL_REVIEW` task, wave C2 removed it. No edit door reads review tasks
under its locks, and no lock, key or order changed with it.

#### Booking soft-delete cancels its PaymentIntents after the commit, never under `lock(1)`

Note what `softDeleteCancelledBooking` does NOT do here. It cancels the deleted
booking's in-flight Stripe PaymentIntents **after** its transaction commits,
never inside it, so no provider round trip happens while `lock(1)` is held and a
provider timeout cannot roll back a committed deletion. That ordering is the
bounded-exception rule applied rather than waived.

#### Three-tier composition: global → lodge → member-credit (#2262)

The manual mark-paid path in `payment-reconciliation.ts` is the settlement body's
second entry point, and it derives its own settlement amount from the member's
credit ledger rather than accepting one from a client. Credit writers serialise
on the per-member `member-credit` key, **not** on `lock(1)`, so the path composes
a third tier — `lock(1)` → `acquireLodgeCapacityLock(lodgeId)` →
`lockMemberCreditLedger(memberId)` — taking them in exactly that order and
deriving `effectiveAmountCents = finalPriceCents - appliedCredit` only once all
three are held. Since #4840 it also takes the booking row right after the lodge
key, before it names its officer on the Payment row (see "A booking writer takes
the booking row before a Member key share"). It takes the same advisory tiers,
in the same order, as `switch-to-internet-banking`, which likewise refuses to rely on other
writers happening to hold `lock(1)`. The reversal takes the first two tiers only:
it writes no amount and reads no credit ledger, but it does restore booking
status and can release capacity.

`lock(1)` also serialises the duplicate-capture adjudication (#1992,
`duplicate-capture-guard.ts`). The PAID claim that wins under `lock(1)` writes
`Payment.settledByTransactionId` in its own transaction (#4211), so exactly one
settlement is ever recorded, and the reversal that clears it holds the same
lock. When a Stripe success arrives for an already-PAID (or, #4285, COMPLETED) booking,
`markBookingPaymentSucceeded` keeps the recorded settler, and refunds any other
arriving capture with no refund history (#1765) only while the recorded settler
still holds net cash, is a card capture that neither the superseded-intent
machinery (b′: a live operation, or #4227 a failed-later refund open rows owe
back in full) nor a duplicate-capture refund operation
(`duplicate_capture_<bookingId>_<pi>`, at any status) owns, or is a non-card
settlement (#2262); with no usable record it refunds nothing new and alerts.
An arriving capture the superseded machinery holds is never refunded on top
(#4283).
That check-then-enqueue is race-free only because every caller runs it under
`lock(1)`: interleaved webhook replays of BOTH captures would otherwise refund
both sides and settle the booking at zero net cash. The
refund itself follows the #1349 enqueue-then-execute shape — the durable
operation (with the slice pinned to the duplicate's own transaction) commits
with the detection, and the Stripe refund executes after commit under the
shared `duplicate_capture_refund_<bookingId>_<pi>` key prefix the recovery cron
replays.

A kept capture's owed-alert marker (an `AlertCooldown` row) is written by the
settle under that lock, or by the payments cron's promotion after it wins the
delete of the capture's "not yet settled" flag, and cleared under neither:
`settleOwedAlert` is one autocommit `deleteMany`, once an alert is delivered or
the drain finds nothing left to tell, and holds nothing else. So `lock(1)` does
not order the write and the clear, and the row does (ALP-1248). Before a replay
is judged already told or not, `holdAlertMarker` updates its standing marker to
itself: the clear then waits for the settle to commit, or has already won and
the replay is told as already paid. `writeAlertMarker` is one `INSERT ... ON
CONFLICT DO NOTHING`, never an `upsert` with an empty `update`, which Prisma
runs as separate statements that throw P2025 when the row goes between them. The
settle takes the flag before the marker, as the promotion does, so the two rows
have one order. No advisory key is added.

Relatedly, the auto-charge cron's pre-charge sweep that cancels
superseded /pay link intents (#1992 Option 1) is a plain Stripe call strictly
OUTSIDE any transaction, after the claim commit: the claim's link revocation
under the lodge lock freezes the set of link intents, and the sweep excludes
every saved-card charge ATTEMPT row — recognised by the `pending_charge_` prefix
on `reference`, the constant the attempt module mints with (#3267,
`INV-PAY-055`) — because a still-unresolved attempt row on this card IS this
run's attempt and is about to be asked about. It also excludes, BY ID, the one
row this run's claim chose to replay: a pre-#3267 shared-key row or a /pay link
intent on the very card about to be charged carries no attempt key, but the
claim treats it as this run's attempt and is about to retrieve it, so sweeping
it would cancel the intent the run is waiting on. (The exclusion used to be two
`reason` literals, because Stripe's shared `pending_charge_<bookingId>` key
re-returned a prior run's intent; there is no shared key any more.)

**#3267 added one writer to every saved-card charge CLAIM, at the same tiers
in the same order.** The claim transactions of `resolveHoldWindowUnderLock`
(the cron), the admin confirm-pending-guests charge branch and — new to the
cohort — `charge-saved-method`, which until #3267 charged with no claim at all,
each call `beginSavedCardChargeAttempt` after the status-guarded PENDING ->
CONFIRMED claim: under `lock(1)` then the lodge lock it reads the payment's
PRIMARY Stripe rows, status-guards a superseded attempt to FAILED, and creates
the attempt row whose own id is the Stripe key. Holding both locks across that
read-then-write is what makes the ledger the double-charge guard the shared key
used to be: two paths can never both hold an open attempt for one payment. The
Stripe-side cancel of a superseded attempt's intent, and the charge itself, run
AFTER commit in `chargeSavedCardAttempt` — plain provider calls outside any
transaction (`INV-INT-003`). A payment already holding captured cash THROWS
inside the claim, which rolls the whole claim back rather than compensating it.
The non-captured release (CONFIRMED -> PENDING) records Stripe's answer on the
attempt row inside the locked release transaction — all three paths, including
the admin route, which until the #3267 review round settled on the base client
BEFORE taking the locks (`settleSavedCardChargeAttempt`, `store: tx`). Two
properties make that release safe against a webhook that captured while the
path was talking to Stripe. The record is FORWARD ONLY (a capture over anything
but refund history, a non-capture only over an unresolved row), so a stale
`processing` read cannot put PROCESSING over the webhook's SUCCEEDED and leave
a PAID booking whose ledger shows no captured money. And the booking's status is
re-read UNDER THE SAME LOCKS after the record: a booking no longer CONFIRMED is
not released at all — the status-guarded `updateMany` would have matched zero
rows and thrown nothing, so the path says so in the log instead of releasing
into the dark. What it says depends on WHICH status it finds. PAID is the
expected loser of that race and is a warning; any other status means a
different actor took the claim mid-charge, which is what the pre-#3267 throw
surfaced, so it is logged at error level and the cron counts the booking
failed. A definite refusal's FAILED mark is a single-row status-guarded
`updateMany` on the base client, holding no lock, because it races nothing (the
intent, if any, is already terminal).

The claim/release/refusal shape is written out three times — the cron, the admin
route and `charge-saved-method` — deliberately. Each has its own surrounding
transaction, its own audit and alert obligations and its own response, and the
only common part is the two lock acquisitions, which are already one helper
apiece; extracting a shared claim helper is a refactor of its own, not part of
#3267 (`INV-PAY-055`).
Since #4993 the release half is shared (`runSavedCardClaimRelease` with
`releaseSavedCardChargeClaim`); each door keeps its own claim, attempt-row
settle and response around it (`INV-PAY-158`).

The same cron's terminal branch for a permanently unusable saved card (#3268,
`INV-PAY-054`) runs AFTER `releaseChargeClaim` has committed and holds no
advisory lock at all: the Stripe detach is a plain provider call outside any
transaction that gates what follows (a detach failure other than
`invalid_request_error` rethrows before either write), and the two `updateMany`
clears (`Payment.stripePaymentMethodId`, `PaymentTransaction.paymentMethodId`,
both matched by the exact pm id) are single-field writes that take no advisory
key. Since #5433 PR 4 they run in one short transaction whose last write is the
two notices' owed markers (`recordSavedCardUnusableNoticesOwed`), with no read,
provider call or settings query in it, so the notices commit or roll back with
the clear; the transaction's row locks are the two updates' own. The setup-intent
route already writes `Payment.stripePaymentMethodId` unlocked, and nothing
writes `PaymentTransaction.paymentMethodId` after the row is created. The race
that matters is harmless: a charge that read the pm a moment before the clear is
refused by Stripe for the same reason and lands in the same branch, where the
second clear matches zero rows and the second detach is an
`invalid_request_error`, which is swallowed.

Organiser cancellation adds a durable veto before it releases the lock:
`group-cancel.ts` writes `GroupBooking.status = CANCELLED` under `lock(1)`
before voiding/refunding Stripe or cancelling children. Settlement apply
re-reads that group status under the same lock and returns `cancelled` without
writing Payments or promoting children. Therefore either settlement wins first
and cancellation observes `SUCCEEDED`/`PAID` and refunds it, or cancellation
wins first and every later capture is refused; a late Stripe capture follows
the deterministic superseded-intent refund path, while a paid Xero invoice is
left unapplied and raises an operator refund alert. Provider calls remain
outside the transaction. Per-child cancellation is also a status-guarded claim,
so a stale child snapshot can never overwrite a terminal transition.

**#2936 adds one that holds the key for a REQUEST rather than a booking.**
`correctBookingRequest` (`src/lib/booking-request-corrections.ts`) is the officer's
one write for correcting an unconverted school or public `BookingRequest` — its
dates, its party, its catering preference, its school name and contact. It takes
`lock(1)` and **nothing else**.

**What the key buys is the school-record fence.** While it holds the key the
claim re-asks which `Organisation` the corrected school name claims (#3367),
read-only, and checks the officer's on-screen acknowledgement against THAT
answer rather than against the one the form rendered. `resolveOrCreateSchoolOrganisation`
is the only writer of those records, and its unique-name claim is the approval
transaction's hold of this very key — so excluding approval is precisely what
lets the re-read promise that no record appeared in between. That is what turns
"this is that school" / "add it as a new school" into a fence rather than a
courtesy tick, and it is why the correction cannot simply drop the key.

**What the key is NOT for: the conversion's own write.** An earlier version of
this section said the claim could not close the correction-versus-conversion
race because the conversion's final write is not version-guarded. That was
wrong, and it is worth correcting rather than quietly deleting, because a
registry entry is what the next writer reasons from. Both
`approveBookingRequest` and `approveSchoolBookingRequest` claim on
`version: request.version` (#1923). The correction's version bump therefore
settles that race in both directions on its own.

**The counterparts that a version fence did NOT close** are the four quote
writers in `src/lib/booking-request-quotes.ts`, and they are the ones this
writer actually had to be reconciled against. A **decline** sets a TERMINAL
status, so a guard reading "not declined, not cancelled" was a complete fence
against it. A **correction sets a LIVE one** — `VERIFIED`, still quoteable,
still correctable — so that same guard sees nothing. All four are reconciled at
the writer, per the checklist in `AGENTS.md`; #3415 replaced the deliberately
unfenced MODIFY/QUERY message writer with a global-lock response claim:

| Writer | What a correction did to it | How it is fenced now |
| --- | --- | --- |
| `createBookingRequestQuote` | a plain update restored the retired price, option totals and stale positional member links over the corrected row | claims on `version: request.version`, and throws before any quote row is touched |
| `sendBookingRequestQuote` | an unguarded quote flip turned a `SUPERSEDED` quote back into a live `SENT` one with a fresh response token — priced on the pre-correction party, against the post-correction dates, with no beds held, because the correction's release runs afterwards | claims the quote row while it is still `DRAFT`/`SENT`; count 0 rolls the whole transaction back, and the email is outside it |
| `respondToBookingRequestQuote` (accept) | a split request/quote write could expose accepted request data while its token still named a live quote, and a correction could otherwise restore a retired price and snapshot | takes `lock(1)`, re-reads the quote and request-owned hold, then claims `QUOTE_SENT -> ACCEPTED` on the request and `SENT -> ACCEPTED` on the quote in request-then-quote order in one transaction; either lost claim rolls both back. A matching retry is read-only. |
| `respondToBookingRequestQuote` (the MODIFY/QUERY branch) | a stale message could re-status a corrected or accepted request and re-stamp a quote already `SUPERSEDED` | takes `lock(1)`, re-reads the request and quote, requires the loaded-version `QUOTE_SENT` request with no accepted pointer and the `SENT` quote, then claims the request before superseding only that `SENT` quote; stale responses return `409` before either write (#3415) |

It joins no capacity tier because it creates no booking and claims no bed. The
`AWAITING_REVIEW` hold a corrected request may still be carrying is released
AFTER this transaction commits, through the shared `cancelBooking` path, which
takes `lock(1)` and then the booking's lodge key itself — so the correction never
nests a self-locking call inside its own transaction. That claim-first ordering
is `declineBookingRequest`'s, deliberately: its worst case is a request still
pointing at a hold covering more than it needs, visible on the officer's screen
with its own Release button, rather than a request that has silently lost beds.

The stale-hold cron independently refuses any request with an accepted quote
pointer (#3415). Acceptance retains its `AWAITING_REVIEW` hold for officer
approval or decline; generic cancellation refuses an `ACCEPTED` linked request
under the global lock. Officer decline claims `DECLINED` before releasing it.

#### A deposit settle and its balance request: the manual settle's tiers, no new key (#5008)

`settleBookingByDeposit` (`INV-ADDPAY-053`) enters the same settlement body as
the manual mark-paid, with the same composition: `lock(1)` →
`acquireLodgeCapacityLock` → the booking row (#4840) → `lockMemberCreditLedger`
→ the Payment row. Every refusal reads the snapshot taken under the first four;
the open-request refusal therefore runs before the Payment row lock, and the
fenced `payment.updateMany` re-asserts that no extra is owing, so one recorded
between the read and the write is a 409. The balance request is created after
that fenced write, under the Payment row lock the settle holds, beside the
deposit's cash row, so no request writer can interleave a second one. The
booking's PAID claim is the same status-guarded `updateMany`: of two deposit
settles one commits and the other is refused. Against a cancel, a cancel first
leaves the settle refused; a settle first is either refused by the cancel's own
drift check or cancelled after it, refunding only from the deposit. Its `lock(1)` is the body's
registered site (`settleBookingPaymentInTransaction#1`); no advisory key or lock
site is added. The manual-payment reversal refuses a deposit settle under its own
locks, by the deposit's cash row (`isDepositSettledPayment`), whatever became of
the request. Proved on PostgreSQL in `deposit-settle.realdb.test.ts`.

### Writer doing both → `lock(1)` first, then per-lodge

#### Capture, confirm-pending, approvals and the Internet Banking switch

The Stripe capture (`markBookingPaymentSucceeded`), the confirm-pending-guests
zero-dollar and charge branches, the `charge-saved-method` claim and release
(#3267), the shared saved-card claim release and stale-claim recovery
(`runSavedCardClaimRelease`, #4993), the waitlist-confirm $0 PAID claim, the admin
return-to-waitlist repair (#2649), the
switch-to-internet-banking hold, the officer's held-request conversion
(`approveBookingRequest`), and every booking modification service
(batch/date/guest-removal) take **`lock(1)` first, then the per-lodge lock**.
`xero-inbound/invoice-paid-effects.ts` is the in-tree precedent for this
composition.

The confirm-pending cron's capacity bump (`resolveHoldWindowUnderLock`) writes
its `BUMPED` booking event inside its own transaction since #5433 PR 4: one
direct, un-swallowed `bookingEvent.create` with `occurredAt` set to the bump's
own time, after the guarded claim and the cancellation ledger lines and before
the markers, so it commits or rolls back with the bump. It also
records its two notices as owed (#5407, moved to the owed-notice mechanism by
#5433, `recordBumpNoticesOwed`): one `OwedNotice` insert of two rows on
primary keys derived from the kind, the booking, the bump time and the
variant (the bumped or the guests-cancelled notice), stamped
with that time and handed back so the delivery claims with the same value,
after the guarded `PENDING -> CANCELLED` claim and inside the same
transaction, under the `lock(1)` and lodge lock it already holds. It adds no
advisory key, no change of order, no read, and no provider call or settings
query (`INV-INT-003`); `createMany` with `skipDuplicates` (`INSERT ... ON
CONFLICT DO NOTHING`), never a caught unique-key error, so the transaction is
never aborted by one. Everything after the commit runs on the base client with
no advisory key and no transaction of its own: each notice's claim is one
`updateMany` on its marker guarded by the marker's stamp (`claimOwedNotice`,
whose stamp rule `owed-notice/stamp.ts` shares with `claimOwedAlert`). Of the
post-commit delivery and the sweeps of overlapping runs (the confirm-pending
job and, every 30 minutes, the email retry job), only one caller holds a
marker at a time, and a lost claim sends nothing; the clear and the defer
touch only a marker still stamped with its own claim. A claim is a stamp, not
a lease: a send still running a kind's whole wait after its claim, or a large
clock difference between two app instances, lets a sweep claim the marker
again. The member is still sent one email (the same event key); the officers
may get their alert twice, the same outcome as a crash between a send and its
clear. Bump markers a release before #5433 wrote to `AlertCooldown` are
drained by the same sweep with `claimOwedAlert`, the same guard on that
table, until #5433's last pull request removes that source.

The Stripe capture's settle records the member's paid confirmation the same way
(#5433 PR 3, `recordPaidBookingConfirmationOwed`), when its caller asks
(`owesPaidConfirmation`: the Stripe webhook, the confirm-payment route, the
confirm-pending job's saved-card charge, and since the card recovery doors the
create-payment-intent and payment-link recoveries and the charge-saved-method
route, each of which passes the flag to the same settle and changes nothing
else inside it): one `OwedNotice` insert of one row on
a primary key derived from the kind, the booking and the moment it was paid,
written by `settleAndPostBookingReceipts` only when the settle body returns a
fresh `paid` (its status-guarded PAID claim), and last in that transaction,
after the receipts and any refund obligation, under the `lock(1)`, lodge and
member credit keys it already holds. It adds no advisory key, no change of
order, no read, and no provider call or settings query, and moves no other
write: amounts, receipts, ledger lines and Xero outbox rows are written exactly
as before, in the same order. A replayed settle that finds the booking already
paid never reaches the claim and writes none. Whether the marker can be written
is decided before the insert, without a write: a booking id that cannot key one
is an error log and the settle commits, so the marker can never roll back a
captured payment for a reason of shape (a database failure of the insert still
rolls the transaction back, like any write in it). Delivery after the commit and
the sweep are the bump's, above, with the member's event key
`<bookingId>:<paidAtMs>`; every card door reaches them through one sequence
(`queueInvoiceAndDeliverPaidConfirmation`), which runs after the settle has
returned and takes no lock or transaction of its own.

The officer's confirm-pending-guests charge asks for it too, unless its own
"do not notify" governs the charge it settles (#5470,
`officerWithholdsConfirmation`, decided after Stripe answers, with no lock: a
fresh attempt settled with its own intent, or the failed-pre-record exception).
Its "do not notify" has to reach the Stripe webhook,
which may settle the same charge first, so the route stamps the choice on the
attempt row (`PaymentTransaction.paidConfirmationWithheld`,
`recordPaidConfirmationChoice`): one update by primary key, or guarded clears
by primary key and by unique intent id, inside its claim transaction, after `beginSavedCardChargeAttempt` and before Stripe is
called, under the `lock(1)` and lodge key the claim already holds. "Do not
notify" sets the flag only on a fresh attempt; on a replayed row it writes
nothing. "Notify" is a guarded clear of the attempt row by primary key and of
each row the claim just ended by its unique intent id (rows the same
transaction already wrote, under the same keys), so a later officer's "notify"
overrides an earlier "do not notify" whichever of those rows is settled.
Before the insert
above, the settle reads that column from the row of the intent it settles (one
read by the unique intent id, under the same keys) and on true writes no marker.
The claim and the settle both hold `lock(1)`, so a settle reads either the
choice or a booking that is no longer PENDING, whose claim then fails and
charges nothing. A released or recovered claim leaves the choice on the
attempt (`releaseSavedCardChargeClaim` writes no payment row). It has two
clears, both the same guarded `updateMany` of a single row
(`paidConfirmationWithheld: true` in the `WHERE`): the later officer's
"notify" above, inside the claim transaction; and
`handPaidConfirmationToMember`, with the write that hands the
payment to the member: inside `settleSavedCardChargeAttempt`'s transaction,
under the Payment row lock and, on a locked release, the caller's `lock(1)`
and lodge key, when the answer recorded needs the member; or alone, by the
unique intent id, at the member's pay door (`payment-link-intent`,
`create-payment-intent`) as it hands that intent back, a door that takes no
advisory lock and writes nothing else there. After a settle it did not win,
the route reads the settled intent's flag once more, with no lock and outside
any transaction, only to tell the officer whether the choice held. No advisory
key, order, provider call or other write changes.

The rest of `resolveHoldWindowUnderLock` records its notices the same way
(#5433 PR 4), each as the last write of the branch that commits the change,
after its status-guarded claim and every write the branch already made, under
the `lock(1)` and lodge lock it already holds: the zero-balance `PENDING ->
PAID` claim, one row of the paid confirmation's kind
(`recordPaidConfirmationOwedUnlessUnkeyable`); the request-origin and split
child `PENDING -> CANCELLED` terminal cancels, two rows each
(`recordHoldEndedNoticesOwed`); and the split child's hold extension, one row
keyed by the payment link it just minted (`recordSplitGuestPaymentLinkOwed`),
written only when the mint returned a link. Each asks the store's rule first
without a write, so an input that cannot key a marker is an error log and the
branch commits. A lost claim returns `already_processed` before any of them,
so it writes no marker. No advisory key, no change of order or tier, no read,
and no provider call or settings query is added; `createMany` with
`skipDuplicates`, as above. The officers' kinds are at least once, the members'
at most one `EmailLog` row per event. The sweep's recovery of a payment link
re-issues it through the booking page's own path
(`prepareSplitGuestPaymentLinkReissue`): its transaction takes the lodge lock
alone, as it always has, and records the new link's email as owed, one
primary-key insert after the revoke-and-mint, as its last write. The sweep
holds nothing when it calls it, and the email goes after that commit.

Officer approval of a held generic request pre-reads only the held booking's immutable concrete
`lodgeId`, then takes global -> that lodge -> the held booking's row (#4857,
"A booking writer takes the booking row before a Member key share") and fully
re-reads both request and hold. It rejects an explicit request/hold lodge mismatch and carries the same
concrete lodge into policy and email context. A null request lodge is never
re-resolved through a default that may have changed after hold creation.

Both held-conversion claims fence optimistically on the request's integer
`BookingRequest.version` (`version: request.version` in the claim `updateMany`
WHERE, mirrored by a JS re-read comparison), not on `updatedAt` (#1923). Every
mutating write of a `BookingRequest` bumps `version: { increment: 1 }`, so a
writer that lands after the converter's locked re-read invalidates the stale
claim. `updatedAt` is `TIMESTAMP(3)` (millisecond precision): two writes in the
same millisecond share a timestamp and would silently defeat a `updatedAt` CAS,
which the integer counter cannot.

School approval has two deliberately different branches. Fresh-create is a
capacity-only admission and takes only the per-lodge lock. Held-reuse converts
an existing AWAITING_REVIEW booking that cancellation/release may claim, so it
takes **global first, then per-lodge**, re-reads the request and hold under both,
and uses a status-guarded `AWAITING_REVIEW -> CONFIRMED` claim before side
effects. A lost claim aborts the transaction.

The linked provisional-child sweep after a parent cancellation follows the
same order. It uses the child's immutable `lodgeId` only to select the lock,
then re-reads the child and conditionally claims `PENDING -> CANCELLED` under
both locks. `cron-confirm-pending` shares the per-lodge lock, so either the
cancel wins and alone runs cancellation side effects, or the cron's confirmed /
charged state survives and the stale sweep runs no side effect.

The #4019 whole-lodge credit/$0 approval and new whole-lodge zero-cash edit
settlements use `booking-ledger-confirmation-sync.ts` under their existing global
then lodge locks (`INV-LOCK-001`/`INV-LOCK-002`). The cash settle uses the same
extracted poster. It keeps the existing per-booking confirmation fence and fee
posting keys (`INV-PAY-047`); edit callers invoke it after their guest/night
writes and modification posting, so first settlement posts the final price
and an already-confirmed ledger keeps its ordinary modification lines.

`switch-to-internet-banking` also recomputes both the locked booking price and
the authoritative `BOOKING_APPLIED` credit aggregate after acquiring global,
lodge, then `lockMemberCreditLedger(memberId)` locks in that order;
the IB payment mirror must never mix a pre-lock price with post-lock credit (or
vice versa). Before any switch write, the post-lock payment source is also
re-read: an already-Internet-Banking payment returns its persisted reference
and hold fields (no hold once `internetBankingHoldReleasedAt` is set), without
another PRIMARY row, credit consumption or hold reset. Both replays, this one
and the early unlocked one, re-run the post-commit invoice and credit-allocation
enqueue on a live booking (`internet-banking-switch-replay.ts`), after the
transaction and holding nothing, re-reading the booking's live state first so
a cancel that committed since the unlocked read queues nothing: both enqueues
are idempotent, and the retry is what heals a first switch whose enqueue failed
after its commit. For a request that reaches the locked switch path, a
concurrent cancellation or deletion wins before the already-IB replay.
Status alone cannot claim a switch: whole-lodge and ordinary no-hold switches
leave the booking's status unchanged (#4019).
The switch and both card mint doors (the pay route and the
`/pay/<token>` link) also exclude each other on lock(1) (#3638,
`INV-PAY-102`): the switch refuses unless Stripe confirms the card intent is
dead before its transaction, and under the lock it refuses when the payment
points at a different intent from the one it retired; each mint door attaches
its freshly minted intent through `attachMintedCardIntent`, a global-only
transaction that re-reads the payment's source and the booking's status and
refuses an Internet Banking or no-longer-payable one.
Waitlist offer confirmation resolves only the immutable lodge key
before locking, then re-reads status and expiry under the lodge lock and fuses
those checks with its update. The expiry reaper returns side effects only for
rows whose guarded revert/cancel actually claimed one row.

#### A compensating transaction gets its own budget, its own guard, and an operator door (#2623)

`POST /api/bookings/[id]/waitlist-confirm` is a **two-phase** writer whose two
phases commit separately, and the seam between them is where #2623 T4 lived.
Phase one (`confirmWaitlistOffer`) commits in its own transaction: it nulls
`waitlistOfferedAt`/`waitlistOfferExpiresAt`/`waitlistPosition` and moves the
booking to `PAYMENT_PENDING`. **From that commit the offer no longer exists.**
Phase two — the $0 `PAYMENT_PENDING -> PAID` claim — then takes global `lock(1)`
and the per-lodge lock afresh, so it can lose those locks or hit the participant
`FOR KEY SHARE NOWAIT` fence and roll back. A $0 booking left in
`PAYMENT_PENDING` holds no capacity, has no payment path and has no offer to
replay, so phase two's rollback MUST be compensated by releasing the booking
back to `WAITLISTED` for the ordinary offer worker.

That compensation is itself a `lock(1)` -> per-lodge transaction, and it runs at
the moment contention is by definition highest — the thing that triggered it is
lock contention. On Prisma's defaults (2s `maxWait`, 5s `timeout`) it was
therefore the likeliest step in the route to fail, and it ran **unguarded inside
the `catch`**: its own failure replaced the mapped retry with an unhandled 500
*and* left the booking parked with a consumed offer. Three rules came out of it,
and they generalise to any compensating transaction in this codebase:

1. **Explicit budgets, sized for who is waiting.** The release runs on `maxWait`
   5s / `timeout` 10s, not the interactive defaults: a compensation that inherits
   the defaults is tuned for the quiet case and fails in the only case it exists
   for. It is deliberately *tighter* than the admin precedents (`saveClubTheme`
   10s/15s, `assignBedRange` 10s/30s) because a **member** is watching this
   request — two attempts cap the visible wait near 30s. Raising it further would
   buy little: the longest-lived holder of global `lock(1)` in the tree is
   `assignBedRange` itself (`bed-allocation-range-assign.ts`, whose `runAttempt`
   takes `lock(1)` inside a `timeout: 30_000` transaction), so a budget that
   always beat the worst
   contender would mean a member waiting a minute for a failure they cannot act
   on. Rules 2 and 3 exist instead of a bigger number.
2. **Bounded retry, then a guard that cannot throw.** One retry on P2028/P2034,
   then the outcome is returned as data. A compensation is never allowed to
   throw past the handler and become the response.
3. **Every outcome is a distinct, mapped answer.** Contention maps to **503**
   (the settled convention — see `admin/site-style/route.ts` and
   `admin-bed-allocation-routes.ts`); anything else to 500; and the compensation
   succeeding maps to the participant fence's frozen 409 or a coded 409/503.
   Every one of them carries `offerRevoked: true`
   (`src/lib/waitlist-confirm-recovery-contract.ts`), because the client cannot
   distinguish a *phase-one* refusal — offer intact, retry genuinely available —
   from a *phase-two* refusal on the shared error code alone, and it previously
   invited a second click on an offer that had already been consumed.

The status guard on the release (`updateMany where status: PAYMENT_PENDING`) does
double duty: it makes the release safe to retry, and it makes a phase two that in
fact committed (a commit whose acknowledgement was lost) match no row, so nothing
is undone. `restored.count === 0` is therefore reported as
`bookingStatusUnconfirmed`, never as "your place was restored".

**When the compensation cannot run at all, the state is operator-only** — no cron
sweeps `PAYMENT_PENDING`, and the member has nothing to retry. That is the one
outcome in this route that gets an operator door rather than a self-healing path:
a `critical` / `failure` `AuditLog` row with action
`waitlist.confirm_offer_release_failed` (filterable by action, category and
severity in Admin → Help & system → Audit Log, carrying the lodge, the stay, and both error
codes) plus a `logger.error` for Sentry, and member copy that names the state
instead of inviting a retry. Swallowing it would have been the worse failure:
silent, unsearchable, and indistinguishable from a booking the member abandoned.

That row is written with an AWAITED `createAuditLog` rather than fire-and-forget
`logAudit`, since #2649 made it the admin repair's entry condition: the repair
refuses any booking without an unresolved report, so a report lost to process
teardown would leave a genuinely stranded member repairable only from a database
session — the thing #2649 exists to remove. The `.catch` guard keeps the previous
failure semantics exactly (a failed write is logged, and the operator-door
response is still returned), and the census records the sink move: the site
total does not change at all, because one sink loses a site and another gains
one, which is why the census's per-site ledger records each site's sink
(`scripts/audit/audit-write-sites.ts`, #5211).

Since #2649 that operator door is a button rather than a database session.
`POST /api/admin/bookings/[id]/return-to-waitlist` (`bookings: edit`, `waitlist`
module) is a fourth `PAYMENT_PENDING -> WAITLISTED` writer and takes the same
protocol as the three that precede it: global `lock(1)`, then the booking's own
immutable lodge capacity key, then a re-read of everything mutable, then a
status-guarded `updateMany` that re-asserts BOTH `status: PAYMENT_PENDING` and
`finalPriceCents: 0` — so a concurrent re-price cannot turn a repair into an
un-confirm of a priced booking. A lost claim `return`s above the allocation
reconcile and above the audit row, and the post-commit block runs on the success
shape only, so the member email and `processWaitlistForDates` cannot fire on a
claim that wrote nothing.

**Why this writer needs the lodge tier at all, since `PAYMENT_PENDING` does not
hold capacity.** It is not a capacity release. `PAYMENT_PENDING` is
BED-ALLOCATABLE (`bed-allocation-lifecycle.ts`) and `WAITLISTED` is not, so the
transition prunes real `BedAllocation` rows through the lock-held lifecycle seam
and must serialise against every per-lodge allocation writer. Capacity is a
separate question, and `booking-status.ts` is the authority on it: a
`PAYMENT_PENDING` booking holds capacity only while `adminCapacityHoldAt` is set
(#1764). Say "bed-allocatable, not capacity-holding" when reasoning about whether
a writer on this status needs the lodge key — the answer is yes either way, but
for the allocation reason, not a capacity one.

That admin hold is itself part of the transition. An officer may set one on any
`PAYMENT_PENDING` booking from the same Admin tools card
(`capacity-hold/route.ts`), so "hold the nights, then repair" is a plausible
order; the claim therefore spreads `RELEASE_ADMIN_CAPACITY_HOLD_UPDATE` and
`RELEASE_WHOLE_LODGE_HOLD_UPDATE` like every other release in the tree and names
what it released in its audit metadata, with the confirmation dialog stating the
consequence before the press. Left in place the flag would be inert at
`WAITLISTED` (enforcement is status-scoped) and then silently RE-ARM under a
different episode's admin and date the moment the booking was re-offered and
confirmed back — with an exclusive hold, re-blocking the whole lodge.

**The guard is provenance, not shape.** `PAYMENT_PENDING` + `finalPriceCents: 0`
+ no `Payment` row is NOT "the stranded shape": **six** other producers reach it,
none of them a waitlist confirmation.

1. The `20260511113000` backfill migration — no price predicate and no "has a
   payment row at all" predicate, and the companion promote migration only
   touches rows that DO have a `SUCCEEDED` payment, so nothing cleans the
   residue up. Its production yield is bounded, though, and the bound is worth
   stating rather than overclaiming: `20260408070000_fix_zero_dollar_confirmed_bookings`
   had already, a month earlier, minted a $0 `SUCCEEDED` payment for every
   `CONFIRMED` free booking that lacked one and promoted it to `PAID`. So the
   rows this backfill can have left in the shape are those created in the window
   between the two migrations — a real class, not a hypothetical one, but not
   "every legacy free booking" either.
2. `modifyBookingDates` — its $0 auto-settle is nested inside
   `if (appliedBeforeClamp > 0)`, so a date change that reprices to zero with NO
   credit applied never reaches the payment upsert. Its sibling
   `booking-modify-settlement.ts` computes `effectivePriceCents` OUTSIDE the
   credit gate and settles the same case to `PAID`, which is what makes this a
   defect rather than a policy.
3. `adminShiftBookingDates` — no $0 settle at all, releasing a free `PENDING`
   non-member hold with every price field left as booked.
4. An admin review approval (`admin/bookings/[id]/review/route.ts`) — no price
   check, and `booking-create.ts` deliberately skips the $0 auto-`PAID` settle
   under `review.blockForReview`, so the booking it releases provably has no
   payment row.
5. The group settlement reaper — a price-blind `CONFIRMED -> PAYMENT_PENDING`
   revert of a never-billed `ORGANISER_PAYS` child.
6. A guest ADD releasing a free `PENDING` non-member hold
   (`bookings/[id]/guests/route.ts`), which mints no payment.

Two near-misses were checked and **refuted**, and are named so the next reader
does not re-add them: guest REMOVAL settles the same case to `PAID` (it reaches
the un-nested settle, because no caller can supply the `ADMIN` actor role its
skip arm needs), and the guest-add route's own
`AWAITING_REVIEW -> PAYMENT_PENDING` arm is unreachable, because an earlier
status gate in the same handler admits only
`PENDING`/`PAYMENT_PENDING`/`CONFIRMED`/`PAID`.

So the route requires an UNRESOLVED
`waitlist.confirm_offer_release_failed` report on the booking
(`findUnresolvedWaitlistStrandReport` in `waitlist-return-contract.ts`), read
under the locks and above the claim, and refuses in plain words when there is
none. "Unresolved" means the newest of that action and
`waitlist.returned_to_waitlist` is the strand rather than the repair: a strand
report is permanent, so without the resolution test a booking that was stranded,
repaired, successfully re-confirmed and later repriced to zero would look
eligible again on a closed incident. The booking row itself carries no waitlist
provenance to read — `confirmWaitlistOffer`'s phase-one claim nulls
`waitlistPosition`, `waitlistOfferedAt` and `waitlistOfferExpiresAt` before a
strand can exist, and `waitlistOfferedLodgeId`/`waitlistOfferedPriceCents` are
set only on the cross-lodge path, which never parks in `PAYMENT_PENDING`.

`waitlist.returned_to_waitlist` therefore carries the id and timestamp of the
strand report it resolves — the row that PROVED eligibility, and which already
holds the lodge, the stay, the price and both error codes — rather than a
snapshot of the four offer columns the claim nulls. Those four are already null
on every reachable strand, for the reason just given, so snapshotting them
recorded four nulls and presented them as evidence.

The post-commit sweep is keyed on `Booking.lodgeId`, **not**
`waitlistOfferedLodgeId`, and this is where it deliberately differs from
`expireStaleOffers`. That path's entry is still `WAITLIST_OFFERED`, and the place
it was offered is at the OFFERED lodge (an offer holds no capacity, `INV-CAP-011`), so
the offered lodge is where its re-offer goes. Here the
lodge key held above, the allocations the reconcile prunes, and any admin hold
released are all `Booking.lodgeId`. Sweeping the offered lodge instead would
process a queue this repair freed nothing at while leaving the nights it did free
unoffered. (The mutable re-read no longer selects `waitlistOfferedLodgeId` at
all, so there is nothing to key off by mistake.)

Its own contention maps to 503 with a retry sentence, not to an opaque 500 — the
same P2028/P2034 set and the same reasoning as the compensation it finishes.
A repair that exists because a lock wait was exhausted must not report its own
exhausted lock wait as "the repair is broken". For the same reason it does not
run on Prisma's 2s/5s defaults, against which the advisory wait counts: it takes
the ADMIN precedent, `{ maxWait: 10_000, timeout: 30_000 }`, matching
`assignBedRange` — the longest-lived holder of `lock(1)` in the tree — rather
than the tighter member budget the compensation uses because a member is watching
that request. It does no adult-member-hosting-coverage work, matching the two
releases above it exactly; whether any of the three should is tracked as its own
decision rather than answered differently for one of them.

One residual window is accepted deliberately: the post-phase-one
`booking.findUnique` that decides whether the $0 branch applies is not itself
compensated. A failure there means the database is unreachable, in which case no
compensating write and no audit row are possible either — the honest answer is
the 500 and the Sentry/health-check path, not a compensation that cannot commit.

`waitlist-confirm-hosting-retry.test.ts` pins all of it, including a compensation
that fails both attempts (503 + the audit row, never a 500) and a contended
compensation that succeeds on the retry.

**The second instance: the saved-card claim release (#4993, `INV-PAY-158`).**
The three saved-card doors (the confirm-pending cron, `charge-saved-method` and
the officer's confirm-pending-guests route) claim PENDING -> CONFIRMED, call
Stripe outside any transaction, and compensate a non-capture by releasing the
claim. That release follows the three rules through one helper,
`runSavedCardClaimRelease` (`src/lib/saved-card-charge-claim.ts`): global
`lock(1)` then the booking's lodge key, `maxWait` 5s / `timeout` 10s (two of the
three doors have a person waiting; an `INV-LOCK-006` exception to the shared
lock(1) budget, stated in an exception comment at the transaction), one retry on
P2028/P2034, and the outcome
returned as data, never thrown. Its status guard (`status: CONFIRMED`) leaves a
booking the webhook settled PAID alone. Where it differs from the waitlist case
is the operator door: this state self-heals. The claim stamps
`Booking.savedCardClaimAt`, so a release that fails both attempts — or never
runs because the process stopped mid-charge — leaves a marker, and the next
`confirmPendingBookings` run's `recoverStaleSavedCardClaims` returns the
booking to PENDING once the marker is 30 minutes old, through the same helper
and with the marker in its guard. A final release failure still writes an
awaited critical `booking.saved_card_claim_release_failed` audit row, and each
recovery a `booking.saved_card_claim_recovered` row. Pinned by
`saved-card-charge-claim.test.ts`, both route suites, `cron-confirm-pending.test.ts`
("#4993") and `saved-card-claim-recovery.realdb.test.ts`.

Because a lost claim `return`s — which **commits** the transaction rather than
rolling it back — the $0 `Payment` row is created strictly *after* the
`PAYMENT_PENDING -> PAID` claim succeeds. `Payment.bookingId` is unique, so a
`SUCCEEDED` $0 row committed onto a booking that never reached `PAID` would both
read as paid and permanently block that booking's real payment row. The general
rule: inside a `$transaction` callback, only `throw` rolls back — a guard that
`return`s must have written nothing it does not want committed.

#### Group-settlement initiation, its combined invoice and joiner payers (#3672)

Group-settlement initiation selects/rejects `GroupBooking.CANCELLED` at entry
and re-checks the durable fence under global `lock(1)` before taking child-lodge
locks or proceeding to either the Stripe or Internet Banking provider path. A
cancelled group cannot mint a fresh PaymentIntent or enqueue a new combined
invoice.

Combined Xero invoice cancellation is a durable compensating workflow. Once an
invoice id is persisted, the same global cancellation fence atomically enqueues
a `GROUP_SETTLEMENT_INVOICE_VOID` outbox UPDATE with an invoice-specific
correlation/idempotency key; this remains replayable even when the original
invoice CREATE operation already succeeded. The create worker does the same if
cancellation wins while `createInvoices` is in flight. To close the otherwise
unavoidable last-check-to-email gap, only the single bounded Xero `emailInvoice`
call spans `lock(1)`: cancellation either commits first (email suppressed, VOID
queued) or waits until the email call finishes and then commits its VOID debt.
No invoice construction, contact lookup, create, or VOID provider call is held
inside that transaction.

The bound is enforced, not assumed (#4919, `INV-INT-003`): one `emailInvoice`
attempt with zero in-lock retries (no rate-limit sleep under the lock) and a
3 s client deadline, in a transaction with an explicit 10 s timeout. Prisma's
timeout counts the wait for `lock(1)`, so the send starts only while the
deadline plus a 2 s commit margin still fits; otherwise it is not attempted.
If the wait for `lock(1)` or a connection outlasts the 10 s timeout itself
(another holder on a longer budget), Prisma refuses the fence with P2028 and
nothing is attempted either. A missed deadline, a 429, a 408 or 5xx, a provider
cooldown, a late start or that contention leaves the email owed: the fence
commits at once, the CREATE row keeps an owed marker in `responsePayload` and
returns to PENDING under `GROUP_SETTLEMENT_INVOICE_EMAIL_DEFERRED`, and the
outbox asks again a minute later through the same fence, re-running every
in-lock check, with the same idempotency key. Usage rows for the call are
written after the fence, not on a second connection inside it.

A settlement waiting on its combined invoice is bound to it (`INV-PAY-105`,
#3642). Every writer that could change it re-reads the settlement under the
same `lock(1)`: the child-commit transaction (a card attempt is refused before
any claim; an Internet Banking change is refused after its claims, so they roll
back, unless the settlement still points at the invoice checked in Xero before
the lock), the Internet Banking settle transaction (which retires the old
invoice and queues the next attempt in the same commit), and the card attach
transaction. The reaper's release transaction retires the invoice in its
commit, except for a cancelled group. The create worker's post-create fence
(`bindCreatedGroupSettlementInvoice`) writes the pointer and the ACTIVE object
link together under `lock(1)`, or abandons the invoice when the settlement is
released, superseded by a later attempt, pointing elsewhere, or at another
total; `releaseUninvoiceableGroupSettlement` FAILS a bound settlement under the
same key when its joiners' stored prices cannot make the invoice. The
paid-invoice and card applies compare what arrived with the total,
invoice and intent read under `lock(1)`. Every Xero read (the replacement
check, the reaper's pre-release check, the VOID worker's pre-read) runs outside
any transaction. No lock key, order or site is added; the realdb proof is
`group-settlement-invoice-binding-races.realdb.test.ts`.

A settle over an existing card payment (`INV-PAY-181`, ALP-1108, ALP-1113)
reads the intent in Stripe before either of its transactions, then has both
re-check the settlement row under `lock(1)`: the child-commit transaction before
it takes a lodge lock or claims a bed, and the bank-transfer settle or card
attach transaction before it retires, writes or queues anything. A payment
applied since ends the request as already settled with nothing written. A
payment this attempt did not read refuses the settle in either transaction; a
card settle also refuses when an invoice has come and gone since. The card's
child commit asks that after its claim loop, and only when it claimed a joiner, so the throw rolls the claim back and the other
window's payment still matches its group; a press that claims nobody is left to
the attach. An attach that writes nothing cancels its fresh intent after the
commit; the intent another press of the same attempt attached (one idempotency
key, one intent) is let through instead, unless it has been refunded since.

The attach replaces a PENDING, FAILED or REFUNDED row, never a SUCCEEDED or
PARTIALLY_REFUNDED one. In the same transaction it re-totals the CONFIRMED
organiser-settled children, with the apply's own query. A total that moved since
the claim (another window's claim, a joiner who left, the reaper's release)
still commits the row, then refuses with no client secret: an unchanged row
would give the next press the same key. The bank-transfer settle re-totals in
its second transaction too, and refuses before it writes.

Beds claimed for a payment that never starts have two writers that release them
(ALP-1126, `INV-PAY-032`), both CONFIRMED -> PAYMENT_PENDING through
`releaseConfirmedChildrenInTx` (`group-settlement-release.ts`):
`releaseFailedSettleClaim`, run when a card or bank-transfer settle throws after
its claim, and the reaper's `releaseClaimWithNoSettlement`. Each is its own
transaction taking `lock(1)`, then the children's lodge locks in sorted order,
then a guarded `updateMany` per child. The first re-reads the group and
settlement and releases only the ids it claimed, unless the group is cancelled,
paid, on a payment its claim did not see or on an outstanding one, or an invoice
nobody has started on, for the confirmed total (a card declined since the claim
included). A closed settlement with no card payment on it has nothing to pay, so
it never stops the release. When the invoice worker has started or bound an
invoice since the claim, it reads the joiners that invoice's request names, keeps
those and releases the rest; a bound one whose request names nobody releases
nobody, nor does a started one that names nobody unless the press's claim read
that settlement. Until the invoice is recorded, names or lines another run left on
the row are not read. The worker writes those names on its own row in its first
fence, under `lock(1)`, so no lock is held while Xero is asked (ALP-1144). A run
that no longer holds the row stores no request over the next run's, a contact
repair's included, and asks Xero for nothing more (`storeRequestWhileHeld`). The worker
names nobody when they do not total the settlement, and raises nothing if the
lines it then builds bill a joiner it did not name. After a release it writes a
FAILED or REFUNDED row
back as it is, which restarts the expiry clock. It never throws, and the reaper
is its backstop. The second re-reads that there is still no settlement and that
the latest claim is past the deadline. A claim's time is `Booking.groupPlaceSince`,
which the trigger `Booking_stamp_group_place_since` copies from the row's own
`updatedAt` in the statement that moves the joiner on (ALP-1164; the cases are
`INV-PAY-033`'s): it takes no lock, and no writer has to remember it. The reaper's own release asks
`groupSettlementReleaseDeadline` again of the row it has locked, leaves a group
whose latest claim is under two hours old, and cancels the payment on that
locked row, so a settle that got the lock first keeps its beds. It asks about the
latest claim once before the lock as well, so its invoice alerts do not announce a
release the locked check then refuses, unless the claim lands while Xero is being
read. The club's day, which decides whether a
group is kept after its check-in day (`INV-PAY-016`), is read once per run
outside every lock and handed in. The freed beds are offered to the waitlist one
joiner after another, detached, because each offer is a transaction of its own. Beds released
between a slower settle's claim and its attach change the total, so that settle
refuses.

A press is handed the outstanding payment it read only if its claim transaction
saw the settlement still PENDING on it and the CONFIRMED children still matching
it. The claim transaction then stamps `cardPaymentReusedAt` on the settlement,
guarded on that status and payment, and writes `updatedAt` back as it was: the
press does not restart the reaper's clock, but the release waits two hours from it,
never more than two past the deadline (ALP-1144). The reaper reads the stamp on
the row it has locked, so whichever of the two is first at `lock(1)` decides: a
release first leaves the row FAILED, and the press is given a new payment.

The counterpart writers are the card apply, the card attach, the bank-transfer
settle, the refunded and failed marks, the failed-claim release and the reaper,
all on `lock(1)`. An officer's capacity hold is not: its route takes only the lodge
key, which the reaper's cancel of the reverted children does not take. No lock
orders those two, so the row does (ALP-1190). The cancel's guarded `updateMany` also
requires the joiner's place time to be the one it judged (`groupPlaceUnchangedWhere`),
and a hold moves that time in its own statement. A hold saved first makes the cancel
match nothing: the joiner keeps their place, and nothing is recorded, emailed or
counted for them. The hold is itself an `updateMany` guarded on `PAYMENT_PENDING`: one
cancelled between its read and its write answers 409 and is not audited, and one that
reads the booking already cancelled is refused there. Releasing a hold takes no
advisory lock, because freeing beds cannot overbook. Its `updateMany` requires the
status and hold it read on a booking not deleted, so a payment or settle that saves
first makes it answer 409, with no audit row (ALP-1195). A settlement release
clears no hold and acts on CONFIRMED children, whom the hold route refuses. Both
orders run in `group-clean-up-capacity-hold-race.realdb.test.ts`. Two
settlement writes take no `lock(1)`: the refund flips in
`settleGroupBookingOnOrganiserCancel` and `executeGroupSettlementRefundPlan`
(`group-cancel.ts`). They are safe because they act only on a SUCCEEDED
settlement with a frozen refund plan on a CANCELLED group, which no settle here
writes to. During a blue/green deploy the old version keeps its own behaviour:
until it has stopped, it can still overwrite a paid row.

A capture not yet applied is invisible to the row, so it stays with the
webhook's superseded-capture refund. The apply asks Stripe whether its capture
was refunded before it opens its transaction. The webhook asks the apply again
immediately before that refund, because a release can make the group match the
payment again, and refunds nothing if it settles. No lock spans the Stripe call,
so a settle can still land during it: the refunded mark then changes nothing,
re-reads the row under its own `lock(1)`, and answers `group_paid`, which sends
the admins a different alert, once per payment. If the refund fails while the group
settles, the admins are not told to refund it by hand. A delivery that finds its
group already paid asks Stripe for that refund, so one that stopped before the
alert is completed by the next. No lock key or order is added; the
two releases above are the only new sites.

A joiner's payer is decided under the same `lock(1)` (`INV-PAY-109`, #3672):
the booking create re-reads the group's settlement before writing an
organiser-settled child, and the paid apply switches every organiser-settled
joiner the paid bill missed to member-pays, with a payer-switch booking event
each, in the transaction that marks it SUCCEEDED. Whichever commits first, the
other sees it. The switch is one guarded `updateManyAndReturn`, so exactly the
rows it changed are recorded and emailed. The reaper's self-heal
(`releaseJoinersLeftBehindPaidSettlements`) takes `lock(1)` alone per group,
re-reads the group, settlement and organiser booking, and applies the same
switch; a switched joiner no longer matches its scan. Emails and the
treasurer's once-per-group alert are sent after commit; the alert pass reads
the events of stays not yet ended and takes no lock. Its `AlertCooldown` claim
is kept once a copy is sent or queued for the email retry cron, so the two never
both send it; the release and the one-day hold match the claimant's own stamp.

An organiser's close or reopen (`setGroupBookingJoinStatus`, #3672 review)
takes `lock(1)` too, re-reads the status under it and writes with a
not-CANCELLED guard. Before, it wrote from a stale read with no lock, so a
reopen racing the organiser-pays cancel fence could write OPEN over the
CANCELLED that the paid apply, the reaper and the switch rely on. The two
sites add registered `lock(1)` entries and no new key or order. The realdb
race proof for the join-versus-paid orders is a stated limit: they are pinned
by mock call order only.

#### The PostgreSQL race harness: CI wiring and its probes (#1881)

Each opt-in race file runs once in a `realdb-all` shard (#5679), including
`concurrency-lock-races.realdb.test.ts`. Each file has an isolated worker.
Files take turns on their shard's migrated `concurrency_race_1881` database.
The loopback, high-port (55442 to 65535) and dedicated-name guards still apply.
The shard checks its JSON report for missing files and skipped tests. The
required `verify` poll blocks merge and image publication unless all four
shards succeed on this attempt. A timing fault now has one chance to surface
per run rather than two. Force important interleavings within the test.

Alongside scratch-table lock/CAS probes, the harness seeds the migrated
application schema and races the real group-settlement failure writer against a
locked PaymentIntent re-point, proving a stale webhook cannot fail the new
settlement attempt. It also exercises trusted induction baselining through
separate PostgreSQL connections: the baseline's `SHARE ROW EXCLUSIVE` table lock
holds an ordinary `MemberInduction` insert until commit, and an already-open
ordinary writer makes the baseline wait and then re-read the committed workflow
before refusing to apply. Further probes prove a real database failure during
the post-create audit rolls back both baseline rows and audit, while concurrent
baseline applies serialize into one inserted set and one no-op. These probes are
still opt-in; without the explicit flag the suite runs only its URL safety
guards and never imports or connects Prisma.

### Member-night guard → per-member lock, ACROSS lodges

"A member cannot hold two bookings covering the same night" is enforced by
`assertNoBookingMemberNightConflicts` (`booking-member-night-conflicts.ts`). This
invariant **spans lodges** — the guard query deliberately ignores `lodgeId` — but
capacity claims serialise only per lodge, so two concurrent writers for the same
member at *different* lodges hold different capacity locks and would both pass
the guard. The authoritative assert therefore takes a **per-member advisory lock
for every member-linked guest, in sorted `memberId` order, BEFORE reading**
(`lockBookingMemberNights`). Callers take it after their per-lodge lock, giving a
consistent lodge → member-night order. The advisory (non-authoritative)
`findBookingMemberNightConflicts` pre-check (used by the request-linking UI)
deliberately does NOT lock. `review-findings-contracts.test.ts` freezes that
every same-transaction member-linked guest writer takes the per-lodge lock before
the guard, and that the guard self-takes the per-member lock.

## Capacity: who claims, who releases, under which lock

Capacity is **per lodge** ("beds available on date D at lodge L"; no path sums
across lodges). Claims take the per-lodge lock keyed on the booking's own lodge.
Releases (freeing beds) can never overbook — the worst case of a release not
serialising against a claim is a momentarily conservative capacity view that
self-corrects — but a release that also flips booking status or moves money
(cancel, hold-expiry) takes `lock(1)` for the status/money reason, not the
capacity reason.

### Pending school-adult beds (#3413)

An unnamed adult on a SCHOOL request is a count, never a guest identity.
`holdBookingRequestSlots` takes `lock(1)` before the immutable lodge key when
the pending count is positive, re-reads and version-claims the request, then
creates the `AWAITING_REVIEW` hold and its per-night anonymous reservation in
one transaction. The canonical occupancy reader adds those counts to named
guest nights. Generic hold cancellation and requester quote cancellation delete
the reservation in the same transaction as the status flip. Reusing an existing
unnamed-adult hold takes the same global-then-lodge locks and rechecks the live
request, held booking and exact reservation nights before returning it. The
quote-expiry worker's two direct hold-release paths also delete it under the
global lock then the held booking's lodge key. `resolveAcceptedSchoolPendingAdults` takes global then
lodge in the same order,
checks the accepted snapshot, hold and reservation after locking, and proves a
unique mapping from original named/pending ordinals to the current party,
including previously named adults. After claiming the request version, it
reconciles provisional held guest/night and booking cents to the accepted
snapshot before replacing anonymous slots (#3794). Existing guest/night ids,
member links, consent, dietary and bed identities stay intact. A lost claim
writes nothing; any failure rolls back prices, names and reservations together.
Night updates group exact proven ids by cents and provenance and require every
row to be affected; statement count depends on distinct prices, not stay length.
The shared naming/approval proof refuses any held night with a NULL price
(`INV-MOD-028`, `INV-MOD-036`); the naming update also excludes NULL rows and
rolls back if its affected count falls short. Accepted terms never fill a blank.
Accepted terms and settlement remain unchanged; this writer adds no lock tier
or provider call. Active matching identities use canonical seasonal membership
policy, so login-disabled member-rate adults still require terms review.
Terminal decline and requester-cancel claims clear the pending adult count;
quote snapshots remain unchanged. A generic hold release retains the request's
count so that an open request can be held again. School and general approval
both refuse a nonzero pending count or residual
reservation under their own global-then-lodge locks. School approval reuses the
accepted-party proof before claiming conversion, retaining per-person cents
and pairing rewrites with proven held guest ids after naming shifts request
positions. Missing or inconsistent accepted snapshots refuse conversion before
effects. Provider calls are outside
these transactions.

### Provisional reservations for held policy-exception requests (#2365)

A held `POLICY_EXCEPTION` `BookingChangeRequest` (see `docs/STATE_MACHINES.md` →
"Booking-policy exception requests") reserves capacity so an eventual approval is
guaranteed to fit: it reserves the incremental beds beyond the unchanged live
booking when that booking is capacity-holding, or the FULL proposed footprint
when the base is **not** capacity-holding (a DRAFT / generic PENDING / un-held
PAYMENT_PENDING / WAITLISTED / BUMPED booking — all editable per
`getBookingEditPolicy` yet outside `capacityHoldingBookingFilter`, so their beds
are not counted for a delta to sit atop) (`computeProposalReservation`,
`src/lib/booking-exception-requests.ts`). It never writes a hold larger than the
lodge's real headroom — the create path runs an admission check under the lodge
lock and refuses an over-capacity hold rather than parking phantom beds. The
reservation ledger keys to a
`BookingChangeRequest` (`PolicyExceptionReservationNight.changeRequestId`), so it
holds **modification** requests. New-booking requests live in the separate
`NewBookingPolicyExceptionRequest` table (#2524's dedicated-table decision) and
do **not** yet hold a provisional reservation — their approval-time capacity
recheck (the NO_HOLD path) is what prevents overbooking until the new-booking
executor and its reservation shape land with the admin approval route (#2526).
`computeProposalReservation` already returns the FULL proposal for a `NEW_BOOKING`
snapshot, so wiring that hold later is additive.

Since #2526 the approval algorithm itself is table-agnostic: it takes a
`PolicyExceptionRequestStore` (`booking-exception-execution.ts`) with a
modification implementation and a new-booking one, and the two share every
concurrency-relevant step — the same pre-read-for-the-lock, the same global →
per-lodge order, the same fresh-role reauthorization, the same guarded `version`
CAS, the same drift gate, the same capacity recheck and the same post-commit
ordering. The new-booking store's `releaseReservation` is a deliberate no-op
returning 0, because that flavour holds no beds; its safety comes from the
approval's own capacity recheck plus the canonical create service's HARD refusal
(`createConfirmedBooking`'s `capacityExceeded` outcome is thrown by
`booking-exception-approval.ts`, which aborts the transaction rather than
committing a claim with no booking behind it). Factoring the store out — rather
than copying the algorithm per table — is what keeps the two flavours from
drifting apart on any of those steps. The binding lock contract every writer
follows:

- **No new advisory-lock family.** A reservation write or release, and the
  approval that turns a reservation into the executed booking, is a capacity and
  (for a modification) money/status transition on a booking, so it composes the
  EXISTING keys in the house order — global `lock(1)` first, then
  `acquireLodgeCapacityLock(tx, lodgeId)`, then the member-night guard's
  per-member key and `lockMemberCreditLedger(memberId, tx)` when credit is
  composed. It introduces no `pg_advisory_xact_lock` **key** of its own, so no new
  key family joins the `advisory-lock-guard.test.ts` inventories — only two
  classified global-`lock(1)` **sites** compose the existing key
  (`booking-exception-request-service.ts` for the request-hold reservation and
  `booking-exception-execution.ts` for the approval / terminal release), each
  minting the key once through a private `acquireGlobalBookingLock` helper.
- **Reservations count as occupancy under the per-lodge lock.** The canonical
  per-night capacity calculation (`capacity.ts`) must count a held request's
  active reservation alongside `capacityHoldingBookingFilter()` bookings, read
  under the per-lodge capacity lock on the booking's own lodge (read-key → lock →
  re-read). A held request never overbooks because the reservation is claimed
  under that same lock.
- **Release is atomic with the terminal transition.** `REJECTED`, `CANCELLED`
  and `SUPERSEDED` release the reservation in the SAME guarded transaction that
  writes the status; a lost `updateMany` claim on `status = REQUESTED` (with the
  integer `version` token) runs no release and no side effect. An `APPROVED`
  request does not "release then create" — the reservation becomes the executed
  booking's own beds inside one transaction, with the canonical booking service
  invoked transaction-aware so there is no mark-approved-then-call gap.
- **NO_HOLD approval rechecks capacity and keeps pending on conflict.** When the
  frozen aggregate is `NO_HOLD` (nothing was reserved), the approval rechecks
  capacity under the per-lodge lock BEFORE the claim; a conflict keeps the request
  `REQUESTED` with a recorded `lastConflictReason` (it does not fail it), so a
  later retry can still succeed.
- **HOLD approval also rechecks capacity — after releasing its own hold.** A HOLD
  request holds its own beds, so the engine cannot recheck it before the claim
  (its own reservation would count against it). Instead it claims, releases the
  reservation, then rechecks under the same lock; if the lodge no longer fits, it
  throws an internal rollback signal that undoes the whole approval (claim +
  release) and surfaces `keptPendingCapacity`, leaving the request `REQUESTED` and
  pending rather than executing an overbooking. The engine asserts capacity itself
  and never relies on the executor seam being a hard refusal.
- **A MODIFICATION approval fails closed without a live-integrity check.** The
  optional `verifyLiveProposalIntegrity` hook is the ONLY gate comparing a
  modification's frozen `base` against the live booking; the tamper hash covers
  only the frozen snapshot. If a `MODIFICATION` reaches the engine without that
  hook it throws `PolicyExceptionIntegrityHookMissingError` (a wiring bug, fail
  loud) rather than executing against a possibly-stale base. New-booking snapshots
  have no live base to drift and legitimately run without it.

The live reservation writer, its `capacity.ts` integration and the transaction-
aware canonical execution are the #2365 execution lane, **built in #2525**. The
wiring, checked against the contract above:

- **Reservation store** — `PolicyExceptionReservationNight`
  (`src/lib/booking-exception-reservations.ts`): one row per held
  `(changeRequestId, night)`, carrying the denormalised `lodgeId` and bed count.
  There is **no `active` flag**: a row exists IFF the request is currently holding
  that night, so release is a `deleteMany` and the capacity read is a plain sum of
  the rows that still exist. `reservePolicyExceptionCapacity` writes the footprint
  (upsert per night, idempotent on the unique key);
  `releasePolicyExceptionReservation` deletes it;
  `buildLodgePolicyExceptionReservationCounter` is the per-night counter added to
  `occupiedBeds` **exactly as the custodian counter is**. Since #2681 it is called
  in exactly one place — `computeNightOccupancy()` in `capacity.ts` — which the
  four capacity engines (`checkCapacity`, `checkCapacityForGuestRanges`,
  `checkCapacityForPartnerSharedAdmission`, `getMonthAvailability`), the
  capacity-warnings cron and the custodian bed-hold write path all read through.
  The lock topology is unchanged — no lock key, acquisition site or acquisition
  order moved, and no read left a lock. Which of those six readers is *under* a
  lock differs, and always did: the three admission engines
  (`checkCapacity`, `checkCapacityForGuestRanges`,
  `checkCapacityForPartnerSharedAdmission`) and the custodian bed-hold write path
  read on the caller's transaction client, so the reservation is still read inside
  the same per-lodge capacity lock the claim is written under;
  `getMonthAvailability` and the capacity-warnings cron read unlocked on bare
  `prisma`, exactly as both did before, because both only display or warn and
  neither admits anyone. Before #2681 the cron and the custodian write path had
  their own occupancy copies and neither counted this term at all — so the
  custodian write path, which does hold the lock, gains one read inside it.
- **Request-hold writer (#2524 service, wired in #2525's integration)** —
  `createModificationExceptionRequest`
  (`booking-exception-request-service.ts`) reserves the incremental hold for a
  `HOLD`-aggregate modification request inside its creation transaction, under
  global `lock(1)` → per-lodge lock, keyed on the new request id. A `NO_HOLD`
  aggregate reserves nothing (the approval rechecks capacity instead), and a
  modification whose footprint does not grow reserves nothing (the live booking
  already holds those beds). The member-owned terminal transitions in the same
  service release atomically under the same lock order:
  `cancelModificationExceptionRequest` (pre-reads the frozen lodge, guarded
  member/booking claim, then `releasePolicyExceptionReservation`) and the
  supersede branch of `createModificationExceptionRequest` (releases the prior
  request's hold before reserving the replacement). A lost claim releases and
  reserves nothing.
- **Abandoned-hold reaper (#2553)** — `reapExpiredPolicyExceptionHolds`
  (`src/lib/cron-policy-exception-hold-reaper.ts`, in the three-hourly general
  cycle) mints **no lock of its own**: it scans candidates outside any
  transaction, then calls `resolvePolicyExceptionRequestTerminal` with
  `to: "EXPIRED"` per request, which takes global `lock(1)` → per-lodge lock and
  makes the guarded `version` claim exactly as the reject/cancel/supersede paths
  do. That is deliberate — a second release implementation, or a job-level lock
  layered on top, would be a new way for the release to drift from the three that
  already work. Concurrency safety therefore rests on the same `version` CAS every
  other transition uses: a decision landing between the scan and the claim wins,
  the reaper's claim matches 0 rows, and it releases nothing. Two overlapping cron
  cycles over the same request produce exactly one expiry and one release, so beds
  can never be credited back twice. The scan is additionally narrowed to requests
  that still have live `PolicyExceptionReservationNight` rows, so the cron's only
  possible effect is returning beds that are genuinely stranded. One consequence of
  leaning on a shared helper: `resolvePolicyExceptionRequestTerminal` returns
  `claimed: false` both for a lost claim and for a row it REFUSES before the claim
  (not a policy-exception row, or an unparsable `proposalSnapshot`), so it now
  reports which — a lost claim self-heals on the next scan, a refusal never does.
  The reaper counts refusals as `unresolvable` in `CronJobRun.resultSummary` and
  logs them at warn, so beds stranded by an unresolvable row surface instead of
  looking like a clean run forever. Its two side effects — the
  `booking-policy-exception-request.expired` audit row and the
  `policy-exception-request-expired` member notice (owner decision, 2 Aug 2026) —
  run only after that helper has returned a claimed outcome, i.e. after its
  transaction has committed and both locks are released, which is the repo rule on
  keeping provider calls outside a transaction. Each is wrapped so it cannot
  throw: a failed send has nothing to roll back and nothing to retry (the beds are
  already in the pool and the request is no longer `REQUESTED`, so a "retry" would
  be a second release), so it is logged and swallowed, `failed` keeps meaning the
  release itself failed, and the rest of the run's candidates are still processed.
- **Transaction-aware canonical services (#2525)** — `createConfirmedBooking`
  (`booking-create.ts`) and `modifyBookingBatch`
  (`booking-batch-modification-service.ts`) each now accept an optional caller
  `tx` via `withOptionalTransaction` (`src/lib/db-transaction.ts`). Standalone
  callers open a self-contained transaction and run their provider work inline,
  exactly as before; a caller that supplies `tx` runs the DB work in that
  transaction and receives a `deferredPostCommit` thunk so email / Xero / Stripe
  work fires strictly AFTER the caller commits. This is what removes the
  mark-approved-then-call-service gap.
- **Atomic approve-and-execute + terminal release**
  (`src/lib/booking-exception-execution.ts`): the approval pre-reads the immutable
  frozen snapshot, then takes global `lock(1)` (one shared
  `acquireGlobalBookingLock` helper, so the advisory-lock inventory sees one site),
  `acquireLodgeCapacityLock` and, for a modification, the row of the booking the
  snapshot names (#4853), before its claim names the officer — the canonical
  service re-enters the lodge lock and takes the member-night / member-credit keys
  after that, preserving global → lodge → booking row → member order. It reauthorizes from fresh DB roles, re-reads the
  request under the locks, runs the proposal-hash tamper gate and the
  `classifyPolicyExceptionDrift` gate, rechecks capacity for a NO_HOLD aggregate,
  claims `REQUESTED → APPROVED` with the integer `version` CAS, releases the
  reservation, and invokes the tx-aware canonical service — all in one
  transaction. A lost claim (stale version, or a losing `updateMany`) releases
  nothing and runs no side effect. `resolvePolicyExceptionRequestTerminal` is the
  reject/cancel/supersede sibling: the same global → lodge lock order and the same
  guarded `version` CAS, releasing the reservation atomically with the terminal
  status write.

Every one of these writers composes only the existing keys, so
`advisory-lock-guard.test.ts` gains two classified global-`lock(1)` sites
(`src/lib/booking-exception-request-service.ts` for the request-hold reservation
and `src/lib/booking-exception-execution.ts` for the approval / terminal release)
and no new key family.

### Finished-stay change-request execution (#3750)

Approving a `LOCKED_PERIOD` change request on a finished stay
(`approveAndExecuteLockedPeriodChangeRequest`,
`src/lib/booking-change-request-execution.ts`) composes only existing keys and
adds one registered global site, `approveAndExecuteLockedPeriodChangeRequest#1`
(`INV-LOCK-002`, `INV-LOCK-003`). Order, in one transaction:

1. Pre-read only the booking's immutable `lodgeId` and `bookingId` (both
   written once); take global `lock(1)` inline, then `acquireLodgeCapacityLock`,
   then the booking row (`lockBookingRowForOwnerRead`, #4845), before the role
   check and the claim. The claim names the officer (a Member key share) and holds
   the request row a member merge re-points, so the booking row comes first, as
   merge orders them ("A booking writer takes the booking row before a Member
   key share"). The canonical `modifyBookingBatch` re-enters all three (no-ops)
   and takes the member-night / member-credit keys after them, so the order
   stays global → lodge → booking row → member.
2. Reauthorise the officer from fresh roles (`reauthorizeBookingOfficerFromDb`).
3. Re-read the request under the locks: `REQUESTED`, `LOCKED_PERIOD`, the
   expected `version`. Check drift (the booking's dates and guest set against the
   request's `original`) and the active-lifecycle status gate.
4. Claim with `updateMany where {id, status: REQUESTED, kind, version}` →
   `APPROVED`, `version + 1`. A lost claim runs no side effect.
5. Run `modifyBookingBatch` on the same `tx` with `finishedStayCorrection` and a
   `preTransaction` resolved before the transaction opened (`INV-LOCK-004`).
   Any refusal throws and rolls the claim back.
6. Write `linkedModificationId`, commit, then run the service's
   `deferredPostCommit` (Stripe, Xero, email, audit) outside every lock.

**Counterparts.** A cancel, capture or refund of the same booking holds
`lock(1)`, so an approval that arrives during one queues behind it and then sees
the committed state — a cancelled booking fails the status gate and nothing is
claimed. Two approvals serialise on `lock(1)`; the second re-reads the request as
`APPROVED` and loses the claim. The acknowledgement path (a stay that has not
finished) claims on `status: REQUESTED` and now bumps `version`, so it and an
execution cannot both win. Proved against PostgreSQL in
`booking-change-request-execution.realdb.test.ts`.

### Adding an existing booking to a work party (fork triyder/AlpineClubBookingsNZ#119)

An officer's "Add to work party" (`addBookingToWorkParty`,
`src/lib/work-party-booking-correction.ts`) composes only existing keys and adds
one registered global site, `correctWorkParty#1` (`INV-LOCK-002`,
`INV-LOCK-003`). It is the #3750 execution's shape without a request row.
Fork triyder/AlpineClubBookingsNZ#130's "Remove from work party" (`removeBookingFromWorkParty`) is the same
writer in the other direction: it adds no key, site or participant, and the
steps below are its steps too (its eligibility rule is
`workPartyRemovalEligibility`). Order, in one transaction:

1. Pre-read only the booking's immutable `lodgeId`; take global `lock(1)`, then
   `acquireLodgeCapacityLock`, then the booking row
   (`lockBookingRowForOwnerRead`, #4845), before the officer is re-read.
2. Reauthorise the officer from fresh roles (`reauthorizeBookingOfficerFromDb`).
3. Re-read the booking and the work party under the locks and apply the shared
   eligibility rule (`workPartyBookingEligibility`), including "already has a
   work party". The list's facts (`readWorkPartyBookingFacts`) are re-read on
   this `tx`: the family rows of the owner and, for an organiser-pays joiner,
   the organiser (owner decision 3 of 18 Nov 2026 on #5149), and a $0 settle,
   so each refusal is made before the edit runs. A dispute hold is refused on
   the edit's own `refundHeldForDispute`, before the commit.
4. Run `modifyBookingBatch` on the same `tx` with `officerWorkPartyCorrection`
   and a `preTransaction` resolved before the transaction (`INV-LOCK-004`). The
   service re-enters all three keys and takes the member keys after them. Any
   refusal throws and rolls everything back.
5. A preview throws a sentinel after the edit and so rolls it back; an apply
   refuses, rolling back the same way, if any money figure, the method or the
   route the money goes by (`quotedRefundRoute`, #5516) differs from the preview's (in place of the edit's own check, `INV-MOD-062`), then commits and runs
   the service's `deferredPostCommit` (Stripe, Xero, email, audit) outside every
   lock.

**Counterparts and idempotency.** There is no claim row: a cancel, capture or
refund of the same booking holds `lock(1)`, and two concurrent applies serialise
on it — the second re-reads a booking that already carries the work party (or,
for a removal, no longer does) and is refused, so the discount and its credit,
refund or amount owed apply once. A refund the
officer chose (triyder/AlpineClubBookingsNZ#129) is the edit's own: its ledger lines (and, for an
organiser-paid joiner, the organiser-child refund debt; for Internet Banking,
the edit's bank-transfer hand-back task, `raiseEditRefundHandBackIfOwed`) are
written in this transaction; a card refund's Stripe call runs after commit, and
a failed one is kept owed as a recovery row. Proved against PostgreSQL in
`work-party-booking-correction.realdb.test.ts`.

### One-open-request slot for exception requests (#2524)

The request-CREATION lane (`booking-exception-request-service.ts`) enforces "at
most one open request per subject" **without any advisory lock** — it adds
nothing to the `advisory-lock-guard.test.ts` inventories. The mechanism is a
DB-enforced NULL-distinct unique column, `openStateKey`, present on both the new
`NewBookingPolicyExceptionRequest` table and the shared `BookingChangeRequest`:

- A `REQUESTED` row holds a deterministic slot value
  (`nbpe:{requestedByMemberId}:{proposalHash}` for a new booking,
  `pe:{bookingId}:{requestedByMemberId}` for a modification); every terminal
  transition NULLs it. PostgreSQL treats NULLs as distinct, so the unique index
  caps the subject at one open row and lets any number of terminal rows — and
  every `LOCKED_PERIOD` row, which never sets the slot — coexist. A losing
  concurrent create raises a `P2002` unique violation, which the service maps to
  a 409; it can never produce a second open row. This is the durable backstop
  behind the application-level open-request check, not a substitute for it.
- **Creation is transactional; the terminal transitions are guarded.** A create
  that supersedes an open request runs in one transaction: it first claims the
  old row `REQUESTED -> SUPERSEDED` (NULLing its slot) with a guarded
  `updateMany`, and only then inserts the replacement — so the new slot value is
  free and a lost claim (`count = 0`) creates NOTHING. Member cancel is the same
  guarded single transition on `status = REQUESTED`, scoped to the owner (and to
  `POLICY_EXCEPTION` on the shared table), with the integer `version` token
  bumped; a lost claim runs no side effect. No live booking is read or written on
  any of these paths.
- **The on-request notification is post-commit and fire-and-forget** — it is
  never awaited inside the request path and its failure is logged, so an alert
  outage cannot fail or roll back a member's request.

## The member-money posting command: the caller's `lock(1)`, asserted, no key of its own (#4626)

`postMemberMoneyEvent` and `reverseMemberMoneyJournal` (`src/lib/member-money`,
Ledger M3a) take no advisory key and add no lock site. They run inside the
caller's business transaction and inherit its tiers (`INV-LOCK-001`,
`INV-LOCK-003`). Two of their checks read and then write, which only the global
key keeps true until commit:

- a **correction** reads what a revenue component still carries, then posts its
  exact opposite. Two corrections of one component under different event keys
  would both pass the read under READ COMMITTED;
- an **exact reversal** of a journal that posted revenue reads that each
  component is unchanged since, then copies the journal's legs;
- a **fresh charge of a component that already has posted legs** (a remainder
  after a full correction) would otherwise race a reversal of that correction,
  and the component would carry its revenue twice.

So the store asks `assertGlobalLockHeld` (`src/lib/global-lock-held.ts`, a
`pg_locks` read for this backend's advisory key `1`) before any of them (for a
fresh charge, after one indexed read finds the component's earlier legs), and refuses
with `GlobalLockNotHeldError` when the caller does not hold `lock(1)`. It is an
assertion, not an acquisition, so the advisory-lock census has no new site to
register. Every door that will post one of these (R01-R04, R21) already holds
the key. Only the first charge of a new component, a plan with no revenue
component, and a reversal of a journal without revenue components need no key:
their event key's unique index makes a duplicate post collapse to one, and
`ON CONFLICT DO NOTHING` makes a concurrent poster of the same key wait and then
replay. A refused check looks the key up once more,
because a same-key poster may have committed in between. Proved against real
PostgreSQL by `member-money-posting.realdb.test.ts`. A batch that applies money,
and a refund reservation or its release, also take the booking's Payment row
(#4691, below). A charge or a reversal that applies nothing does not.

## The M3b booking doors and member merge's journal transfer (#4627)

Ledger M3b adds no advisory key and no new lock site. Its participants:

- **The booking doors** post through `postBookingLedgerJournal` inside the
  transaction of the legacy chokepoint that called it: the confirmation poster
  (the settle body, the group settle, the whole-lodge $0 paths and the school
  request's PAID), the modification poster (every edit door), review close and
  the cancellation poster (every cancel path, the hold-release and capacity
  crons, the Xero late-capacity cancel, the organiser's child cancel), and the
  booking-ledger back-post filling a door's gap. Every one holds `lock(1)`
  before it posts, which is all the engine asserts (it refuses a correction or
  re-charge without it). Most also hold their lodge key; two do not: an edit
  review's closure, and the organiser's per-child cancel (which reconciles beds
  under `lock(1)` alone). The adapter reads nothing that depends on capacity,
  so it relies on `lock(1)` and the booking row, never on a lodge key.
- **The booking row.** Before it reads the owner the adapter takes the booking's
  row lock, `FOR NO KEY UPDATE`, the strength an UPDATE takes. Most doors have
  already UPDATEd the row in the same transaction, so for them it adds nothing.
  A review closure whose re-base declines writes no booking row, and could
  otherwise take this lock late, after an account-credit mint's KEY SHARE on the
  owner's Member row, an inversion against member merge (owner move, then
  `Member … FOR UPDATE`). The same inversion was already reachable through the
  closure's credit give-back and local refund allocation, which insert
  `MemberCredit` rows. So `resolveManualRefundTask` takes an edit review's
  booking row before any of those writes. Since #4840 it takes it before the
  claim too, right after `lock(1)` and before the task re-read, because the
  claim's `completedByMemberId` is itself a Member key share (see "A booking
  writer takes the booking row before a Member key share").
- **Member merge** takes no `lock(1)` (see "Merge joins the bed-allocation
  cohort"). Its transfer posts no revenue, so the engine needs no key, and it
  runs after the booking-owner move and the sorted `Member … FOR UPDATE` set. The
  owner move UPDATEs each booking row, so it waits for any door that holds one.
  That door's charge to the merged-away member is then committed and in the
  balances the transfer re-reads. A door that starts later blocks on the row the
  merge holds and then reads the survivor as owner. Neither order strands a
  balance or posts one twice (`booking-ledger-journal.realdb.test.ts`).
- **The posting context** (club date, currency, tax treatment) is resolved
  before each door's transaction (`INV-LOCK-004`), on the club zone the door
  already read where it has one, so the door keeps one club day.

Reconciled against #4626 (the command and its `lock(1)` assertion), #4564 (M2's
RESTRICT keys and the journal-aware teardown), #4622, #4629 and #4630, the last
merges touching these writers.

## M5c credit writers and member merge's credit transfer (#4517)

Ledger M5c adds no keyspace. It adds one lock site, `tryLockMemberCreditLedgers`
(`member-credit-ledger-lock.ts`), the existing per-member credit key taken with
`pg_try_advisory_xact_lock`, and posts the remaining credit writers under keys
they already hold (`INV-LOCK-001`, `INV-LOCK-003`):

- **Officer approval, deduction cancel, own-money withdrawal.** The member key
  alone, first in each transaction; the journal context is resolved before it
  (`INV-LOCK-004`), the cancel's Xero reads before that. None writes a `Payment`.
  A merge can commit during those Xero reads, so the cancel reads the
  correction's holder again under the key and refuses, before any claim, when it
  is no longer the member the officer named (ALP-1206).
- **The converge (#4219)** keeps `lock(1)`, then the member key; its give-back
  takes the booking's `Payment` row inside the store after both, and its own
  `Payment` write follows (`INV-LOCK-002`).
- **The mirror (#4270)** keeps the member key alone. Its write-down and undo post
  no application, so they take no `Payment` row.
- **Credit-note repairs** take the member key before the `Payment` row. A give-back takes the
  booking's `Payment` row in the store. Both precede the repair's own payment update.
- **Every credit application** (`postMemberCreditApplication`: `applyCreditToBooking`,
  the R01 after-charge posters, and the repairs above) locks the booking's `Payment` row
  before it checks collections, under the member key its caller already holds, and passes
  that live-charge reading to the store, so a competing receipt cannot turn a skip into a
  rollback. A booking with no unique `Payment` row is not refused there: the checks may
  still skip, and a post they allow is refused by the store's own lock, as before M5c.
- **Member merge** takes no blocking credit key. First in each participant
  attempt, after its lodge keys and before any row move or `Member` lock, it tries
  both members' keys, sorted. A busy key throws `MemberCreditLedgerBusyError`;
  the wrapper rolls the attempt back to its savepoint, which releases the keys
  and every moved row (checked against PostgreSQL: a rolled-back savepoint drops
  a transaction-level advisory lock taken inside it), pauses 50 ms and retries
  within the participant budget, else refuses `merge_credit_ledger_busy` (also
  when the pause itself spends the budget). A retry caused only by a busy key keeps
  the lodges the opening prefix locked, so a lodge that appeared since is still
  `partner_share_lodge_drift` (#2672). So
  merge never waits on a credit writer, and a writer that queues on merge's key
  while holding a `Member` key share is freed when that attempt rolls back. The
  keys then stay held to commit, so `postMemberCreditMergeTransfer`, after the
  receivable transfer, reads lots no credit writer can change.

Proved in `member-money-credit-writers.realdb.test.ts` (an approval queued
behind a credit-key holder; a real merge racing a holder of the merged-away
member's key, sampling `pg_locks` for an advisory wait, probing from a third
session that the first sorted key is released between attempts, and updating
the moved lot row from the holder) and pinned in `advisory-lock-guard.test.ts`.

## The M3c bank-transfer binding doors and the confirmation bridge (#4628)

Ledger M3c adds no advisory key and no new lock site, and changes no door's lock
order. Its participants:

- **The binding doors** post R01 through `postPendingBookingJournal` after
  their booking, guest and payment writes, inside the transaction that already
  holds global `lock(1)` then the lodge key: the internet-banking arm of
  `createConfirmedBooking` (its own transaction, or the exception approval's),
  the switch to internet banking (which also holds the owner's credit-ledger
  key, taken before), and both pay-on-account arms of the school and member
  request approvals. Each resolves its posting context before the transaction
  (`INV-LOCK-004`): the bookings route, the group join (an EACH_PAYS_OWN joiner
  may pay by internet banking) and the switch route read it, the approval reuses
  the batch executor's, the school approval reads it on its club zone. The
  create's input type requires the context wherever the method can be internet
  banking, so a caller cannot omit it and compile.
- **The pending-charge syncs.** The modification and cancellation posters,
  reached by every edit and cancel door under its `lock(1)`, re-state a pending
  charge where the booking is not yet confirmed on the ledger. They read the
  stored rows the door just wrote; nothing depends on capacity.
- **The confirmation bridge** runs at the top of `postBookingLedgerJournal`,
  so every confirmation door (the settle, the Xero receipt, an edit's
  auto-pay, the group settle, the back-post) links its first legacy lines under
  the `lock(1)` it already holds. Appending source links to a sealed batch takes
  no lock on the batch's rows; the unique link key refuses a second link of one
  line. A restatement, when needed, is a correction, which the engine refuses
  without `lock(1)`. It takes the booking row lock first, as M3b's adapter does.

Reconciled against #4636 (M3b: the doors, the booking row lock, the inactive
journal), #4630 (M3a) and #4634 (the finished-stay fee owed, which the planned
confirmation includes), the last merges touching these writers.

## Member-money applications and refund reservations: the booking's Payment row (#4691)

M6a posts a combined card or bank receipt after the children's charges, inside
the group settle's existing global and lodge locks. The settle has already
written the children's Payment rows. Collection uses those same rows, in
booking-id order, without a new advisory key or Booking row lock. Receipt,
share links and applications commit or roll back with the settle.

Ledger M4a adds no advisory key (`INV-LOCK-001`, `INV-LOCK-002`). One participant
joins an existing row lock (`INV-LOCK-003`): `lockMemberMoneyPayment`
(`src/lib/member-money/internal/application-read.ts`) takes the booking's
`Payment` row `FOR NO KEY UPDATE`, the same statement and strength as
`lockPaymentForRefundedTotal`. It runs before the first write, inside the
caller's transaction, for three writes only:

- a batch that records applications, including a reversal that copies them;
- a refund reservation;
- a release of one.

A charge, an adjustment, or a reversal that applies nothing does not take it, so
the M3 doors keep the lock order they have. Within a transaction that already
holds the row, PostgreSQL treats the second take as already held. The engine
never takes the booking row, and it does not acquire `lock(1)` for an
application: the Payment row is what keeps two applications, or a reservation
and a release, from both passing the caps. A price edit still changes the live
charge under `lock(1)` without this row, so the charge cap (C2) can be over or
under; that is the accepted limit, and the population check does not fail it.
M4a left the application and reservation commands inert. M4b activates receipt
applications, and M4c refund reservations (below). Proved
against real PostgreSQL by `member-money-applications.realdb.test.ts`.

Reconciled against #4668, #4671, #4667, #4666, #4664, #4659, #4658, #4654, #4653
and #4662, the merges the M4 plan checked against these writers, and against
the open credit-release work that shares this Payment row. No new edge: the
store does not take a booking row, and merge never waits for a Payment row
(#4823: see "Member merge never waits for a Payment row").

M4b (#4516) activates receipt applications through `postBookingReceipts`. Its
cash, application and exact-reversal writes run under the same Payment row as
the legacy write (`INV-LOCK-001`–`003`). W1 retains global → lodge → member →
Payment ordering. Saved-card capture, additional capture, superseded capture and
cancelled-primary capture take only Payment. The cancelled-primary upsert and
the formerly unlocked superseded-success write now enclose their legacy write
and receipt in one Payment-row transaction. No new advisory key or provider call
is introduced. Settings and timezone resolve before transactions.

M6a moves later-invoice cash out of this hook to its own door, which holds
`lock(1)` then the Payment row and reads the owner the same way, without locking
Booking. `postBookingReceipts` no longer posts or reverses those rows. From the
receipt catch-up's `--execute` only (`repairExtraResidue`), it still moves a
balance a merge left on a former owner for a later-invoice receipt already
posted and its reversal: a Payment-row writer without `lock(1)`, as this hook's
own residue moves are, and exact per event, so the door and the catch-up cannot
post one move twice.

Each decision the hook acts on is read under the Payment row, never before it:

- **The owner, once per call.** The receipt reads the booking's owner without
  locking Booking, once, and every receipt it posts names that debtor. Every
  collection lands on that owner's live obligation, the tip of the charge chain,
  so a merge committing mid-call never drops a collection and never strands one
  on a superseded obligation. A receipt deferred before a merge is applied
  through the credit the merge chain carried to the owner: an exact residue
  move, or a zero-net stand-in when the merge's snapshot netted it. D4 moves
  merged-debtor residue hop by hop, only ever onward along the merge chain to
  the owner; an intermediate hop may be a member that has itself merged away.
- **Charge successors.** Merge reads no application state under a Payment row, so it posts no CHARGE
  successor: application state it read could miss a collection committing
  beside it. The first collection by the new owner posts the successor under
  the Payment row, sized from the live charge less everything collected.
- **Additional capture.** `markPaymentIntentTransactionSucceeded` decides
  collect from the booking's status and `deletedAt` read under the Payment row
  a cancel also takes; a route's or webhook's earlier read is not used.
- **Superseded capture.** The flip is a status-guarded `updateMany` under the
  Payment row. A row captured or refunded since the caller's read is left
  alone, and a lost claim posts no receipt.
- **C2.** The hook clamps a collection to one live-charge read and the engine
  checks C2 against that same read. A price edit under `lock(1)` alone can
  commit between them; the collection is then ordered before it (the accepted
  over-collection the census reports), never a refusal that rolls back the
  legacy capture write.
- **Nothing to do.** With nothing selected, every receipt and reversal bridged
  and no merged-debtor balance, the hook returns after those reads, adding no
  per-line work under its caller's locks.

The Xero receipt posts after the delivery's body completes, never from a
`finally`, so a body that fails in SQL surfaces its own error. It collects only
the PRIMARY rows that delivery moved to captured, and only on the paid arm.

Counterpart reconciliation at M4b's base: #4776 (engine caps and Payment lock),
#4749, #4727, #4714, #4706, #4698, #4700, #4694, #4689 and #4684. Their capture,
recovery claims, exact markers and outbox/provider behaviour remain unchanged.
Open #4779–#4784 and #4496 have no competing receipt writer; the owner's serial
waiver covers them. `member-money-capture-writer-census.test.ts` inventories all
transaction mutations, generic capture callers and each new receipt hook.

M4c (#4516) activates refund obligations, reservations and card refund cash.
No new advisory key; one participant, the booking's Payment row, joins more
writers (`INV-LOCK-001`–`003`). Each mutation and its tiers:

- **R05 at a door**, in the door's transaction after its legacy debt, under the
  door's own tiers plus the Payment row the engine takes (a no-op where held).
  A paid card cancel keeps global → lodge → member → Payment, then the booking
  row its R04 already took. An approved appeal takes global → booking row →
  Payment → its request's claim (review F1): the booking row right after
  `lock(1)`, as the edit doors order it, because a member merge moves the
  booking's owner and then the request's member, and an appeal that claimed the
  request first would wait on the merge's booking row while the merge waited on
  its request. The edit reductions take global → lodge → booking row (R02's
  debtor read) → Payment: a new explicit Payment site, on the edit doors'
  existing booking → Payment edge. An edit review's card refund posts after its
  re-price, so any member credit key comes before the Payment row. A duplicate
  or capacity-race capture posts in W1's body after its held R06 and reads the
  owner without the booking row (review F1), defensively: W1 holds the Payment
  row there, so the booking row taken then would add a Payment → booking edge
  against a merge, which holds booking rows from its owner move on (#4823 made
  merge never wait for a Payment row). No other cycle is known: a journal line names its debtor by id,
  with no foreign key, so the R06 takes no lock on the Member row. A
  treasurer-approved late capture takes
  `lock(1)` and the booking row in `resolveManualRefundTask` before the Payment
  row `prepareLateCaptureDecision` takes (#4824, #4516 M4d), and reads the owner
  under that row. Read first, a
  `charge.refunded` sync, a "Paid another way" close, or an automatic refund or its recovery replay
  committing before the claim was planned again; proven against real
  PostgreSQL by `late-capture-approval-refund-race.realdb.test.ts`.
- **A kept late capture** (the approval task dismissed) takes the same
  `lock(1)`, booking row and Payment row before its claim, reverses an unpaid,
  unreserved capture-return R05 an automatic refund posted (review M5), then
  posts the keep. The reversal reads the owner under the booking row it already
  holds (#5191; taken again, a no-op). Its keep takes the capture's
  supplementary-invoice anchor (`lockKeptCaptureAnchor`) after the Payment row
  and before the claim, so the door's order is lock(1) → booking row → Payment
  row → anchor → task claim; the plan after the claim re-takes the anchor, and
  the revived invoice's receipt enqueue re-takes it again (#5220). Every other
  task-row-then-anchor writer either holds `lock(1)` first or, on a task still
  OPEN, returns before the anchor, so no cycle. Proven through the real door,
  caught waiting on the anchor, by `kept-change-capture-record.realdb.test.ts`
  (#5312).
- **A #2700 hand-back** of a late capture (no approval intent) takes the same
  Payment row before it reads what its capture still holds, then claims
  (#4838); since #5997 after `lock(1)`, with no booking row. Nothing between takes a lodge, member-credit or task-row lock: the
  group-mirror and card-shortfall routes return before locking for this kind.
  Read first, a `charge.refunded` sync committing before the claim let the
  mirror land on another charge's headroom as well; proven by
  `late-capture-hand-back-race.realdb.test.ts`. So does a legacy #2700 row
  raised before `kind` existed (NULL kind), which only its reason sentence
  identifies (`isLateCaptureHandBackTask`, #4843): the same order, and the
  same two routes return before locking for a NULL kind; the suite runs every
  case on one.
- **An appeal's `release_claim`** (#5191) is retired (ALP-921): the approval
  writes its card refund's recovery row in its claim, so a row that cannot be
  written rolls the claim, its R05 and its bank task back together, and nothing
  is released after the commit. The approval itself keeps global → booking row →
  Payment (review F1).
- **A whole R05 reversal after a member merge** (#5191): the keep and a part
  to check's dismissal (and, before ALP-921, an appeal's release) post the exact mirror of the R05 on the
  debtor it named, then carry any receivable that leaves on a merged-away
  member along the committed merge chain to the owner they read under the
  booking row, one `merge-residue` transfer per hop, as a reversed receipt does
  (D4). The R05 itself is carried first when the merge's snapshot missed it:
  the reservation step reads its debtor without a lock, so its R05 can land on
  a member after that member's snapshot. Merge first, the owner move has
  committed, so the door reads the survivor and moves the residue; door first,
  the merge waits on the booking row and its snapshot nets the reversal, so
  nothing moves. No new key or site. Proven in both orders against the real merge by
  `member-money-refund-appeal-merge.realdb.test.ts`.
- **The reservation step** runs in its own short transaction on the root client,
  before each keyed slice is sent, taking only the Payment row. It takes that row
  before anything else, for a booking outside the journal too, and refuses a slice
  a live dashboard answer records as paid (#5535, `INV-PAY-176`): the answer is
  written under the same row, so it is seen or it waits. It releases the
  same sender's superseded reservations with their funding (review F3: never
  another sender's), posts a deferred R05 (a superseded intent's or an
  automatic late capture's return) and the lazy refund successor, takes back
  the slice receipt's own collection for a shortfall, funds and reserves, under
  the key's next generation where an earlier one was released without a refund
  (review F4). A refusal commits nothing, and the door that committed earlier
  stands: the recovery runner, refused for a broken cap, stops the row dead
  without a retry, while an inline send refused because a dashboard refund paid
  the slice leaves the row `PENDING`, and the runner, with nothing else owed,
  closes it `SUCCEEDED` without sending.
- **R12, an answer and R13** run in the one cash writer (`postCardRefundCash`),
  always under the Payment row, from four callers.
  `recordStripeRefundsAgainstTransaction` runs it after its aggregate, under the
  Payment row it took first, before a failed-later debt is kept. A dashboard
  refund's answer and Undo run it after their plan claim (#5535,
  `followDashboardAnswersInJournal`). The owner's `--reconcile` runs it for one
  payment per transaction. `answerSupersededFirstRequest` (#4516) runs it in a
  transaction of its own, taking the same Payment row, when a superseded
  intent's refund row finds nothing outstanding and its first request's refund
  was never answered.
  Every card refund row of the payment is read there, so a run that missed one is
  caught up by the next. The recorder's own transaction runs on
  `PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`, because its wait for the row counts
  against its budget; joined to a caller's, it keeps the caller's.
- **"Paid another way"** posts R14, its CLOSED_WITHOUT_REFUND releases and a
  kept rest's close-out under global → Payment (→ the late capture's approval
  task row), after its record and line.
- **Merge** takes no `lock(1)`. It updates one Payment column,
  `manuallyMarkedPaidByMemberId` (the officer who marked it paid), last and
  `NOWAIT` (review F5, fixed by #4823: "Member merge never waits for a Payment
  row"). A refund
  family's successor is posted by the first refund writer that finds the owner
  moved, under the Payment row, sized from the tip's remaining refund-payable
  balance, as M4b posts CHARGE successors. A reservation made before a merge is
  answered on the survivor's successor; the family caps count both.
- **A whole withdrawal after a successor (#5438)** closes the family on the
  survivor, debiting every successor still owing above 0 and crediting the root
  (`closeWithdrawnRefundFamily`, `refund-successor-close|<reversal>|<tip>`) in the
  withdrawing door's own transaction, right after the R05's reversal: global →
  booking row → Payment, the order every such door already takes (the late-capture
  keep, a hand-back's dismissal). No new key
  or tier (`INV-LOCK-001`); the close asserts `lock(1)` before it posts, and
  reads the family's refund-payable only under all three. A family closed
  already nets 0 on every successor and posts nothing; the store replays the key.
- **The owner's command** (`member-money:refund-reservations`): `--reconcile`
  runs the cash writer for one payment per transaction under its Payment row
  (`reconcileRefundReservations`): a payment that fails rolls back alone, is
  reported, and the run carries on;
  an OPERATOR release takes only the Payment row and audits in the same
  transaction. `--repair-refund-families` (#5438) runs
  `repairBookingRefundFamilies` through `repairRefundFamilies`
  (`src/lib/refund-family-repair.ts`) for each booking the census lists with a
  repairable `REFUND_PAYABLE_UNBALANCED` family, one transaction each on the
  `lock(1)` budget (`INV-LOCK-006`, which the budget census now checks through
  the `@/lib/member-money` barrel), in the withdrawal doors' order
  (`INV-LOCK-002`): `lock(1)`, the booking row, then the Payment row,
  re-reading under them. A booking the journal refuses rolls back alone and
  the run carries on. Exactly one close per family rests on the close's unique
  event key and the Payment row lock; `lock(1)` keeps the repair in the
  doors' cohort. Two repairs, and the keep first, are forced in
  `member-money-refund-appeal-merge.realdb.test.ts`; the repair-first order
  proves no locking (a live debt is not repairable). Its `lock(1)`
  site is registered (`INV-LOCK-003`, `repairBookingRefundFamilies#1`). The
  census is a read-only repeatable-read snapshot.

New edges, and why they cannot deadlock: booking row → Payment only under
`lock(1)` (the edit doors, the review and now the appeal), and Payment → booking
row only under `lock(1)` (W1's R01, the back-post); two `lock(1)` holders never
interleave. Against a merge, which takes no `lock(1)`, a door that reads the
owner under the booking row takes that row before anything the merge takes
after its owner move (the request's row, a Member row's `FOR UPDATE`), proved
in both orders by `member-money-refund-appeal-merge.realdb.test.ts`. Merge takes
its Payment rows `NOWAIT`, so it is in neither direction's cycle (#4823).
Payment → the approval task row in a "Paid another way" close, and Payment →
that task's claim in a late-capture approval or keep, in the same order; a
#2700 hand-back's claim the same (#4838), and its dismissal takes no Payment row.
Payment-row-only writers never take a booking row.

Counterpart reconciliation at M4c's base (`0d678da`): #4791 (M4b receipts),
#4749, #4727, #4714, #4706, #4698, #4700, #4694, #4689 and #4684. Their recovery
claims, exact `madeRefundId` and key-generation markers, preflight and outbox
behaviour are unchanged; the Stripe request each sender makes is byte-identical
(`card-refund-obligation-census.test.ts`, `member-money-refunds.realdb.test.ts`).

## The combined group invoice's export manifest: no lock, the unique keys (#4525)

`recordCombinedGroupInvoiceManifest` and `releaseCombinedGroupInvoiceManifest`
(`src/lib/member-money/internal/combined-group-invoice-manifest.ts`, ALP-437)
each run in short transactions of their own: the record after
`bindCreatedGroupSettlementInvoice` has committed, or on an already-bound
return; the release after a void handler finds the invoice void, voids it, or
finds no such invoice, or from the payments cycle's sweep below. Neither joins
that bind's `lock(1)` nor takes any key (`INV-LOCK-001`: a manifest or a
release changes no booking status and no settlement money), and neither changes
the void's or the create's operation. The exclusion is structural: the
manifest's unique `(documentRole, legacyKey)`, the coverage key per generation,
and the partial unique index that lets only one primary or combined invoice
cover a component at a time. Two racing recorders, or a primary and a combined
recorder on one component, meet a unique violation (P2002), and the loser
writes nothing and logs. A combined loser re-plans in its second step below, as
`ALREADY_COVERED` if the winner still covers the component (a winner from the
same settlement's earlier attempt too: owner decision, 25 Nov 2026, #4525). A
primary loser retries once and records `ALREADY_COVERED` behind the winner
(#5478, below); the combined cover stands (ledger §7). A combined `ALREADY_COVERED` conflict
becomes cover once the earlier invoice's cover is released: a successor
manifest under `coveredAfterReleaseKey`, written by the recorder in a second
transaction after its own row commits, and reached again by the release's retry
after the release commits (which reads the replacement's CREATE row by the
current attempt's key while that row names no invoice, its email still
sending). Those reads take no lock, so the invoice may be abandoned and the
next attempt queued between them; the retry reads the binding again after the
rows and keeps an unnamed row only while the settlement still names the
invoice (an abandoned invoice is never bound again), so no later attempt's
request is recorded under it. Whichever of a record and a release commits second sees the other, so
both orders end covered; a recorder whose own row lost the key (P2002) still
runs that step. Two successor writers meet the key, and one is left. A
successor written while the replacement's own void releases its conflict is
released too: the recorder re-reads its invoice's releases after writing, and
the release sweeps a second time after its commit. A record whose own invoice's
void released nothing (the void's release ran before the record committed)
meets the same rule: the recorder reads the invoice's VOID operation after
writing and releases when it finished void or not found, and the void handler
releases once more after that row completes (`releaseCoverageAround`), so
whichever commits second sees the other. Three gaps remain, and one sweep heals
them. Two are crash windows, each a process crash inside that already narrow
race: the handler dies after completing its VOID row and before its last
release, or the recorder dies after its own or its successor's commit and
before its VOID read or release re-read, once the void's last sweep has run.
The third is the deploy: while the old colour drains, its void handlers write
no release at all. Each leaves cover live on a void invoice until the payments
cycle's `combined-invoice-cover-release` sweep
(`sweepVoidedCombinedGroupInvoiceCover`) runs: it reads from the SUCCEEDED
VOIDs that ended their invoice and still have an unreleased combined manifest,
and releases each through `releaseCombinedGroupInvoiceManifest` (no second
writer), so the bound is one
15-minute payments cycle once the new code runs the cron leader (ledger §7). It
takes no lock either: its release rows are keyed by manifest, so a sweep beside
a handler's or recorder's release writes one row, and the release's own second
pass and retry run as above.

A group child's primary invoice raised while a combined invoice covers its
components (#5478) follows the same pattern without a lock: its recorder reads
live invoice cover in the transaction that writes its manifest, records
`ALREADY_COVERED` when another invoice holds a component, and retries once if
a COVERED plan loses the coverage key (`retryLostCoverageRace`). Its successor
is written in a transaction after that commit (the recorder's second step), and
every combined release re-plans the released children's primary conflicts after
its own commit: the group's replacement invoice first, then the children. The
successor's plan is read from the child's CREATE
operation that linked the conflict's invoice. That operation records the
invoice in its request in the transaction that links the payment
(`persistPrimaryInvoiceLink`), before the recorder runs, so either side finds
it while the operation is still RUNNING, and after it ended FAILED or was
resolved by hand (neither rewrites the request); that is what makes "whichever
commits second sees the other" true here. A replacement combined invoice and a
child's own primary invoice never both hold a conflict for one child: a child
gets its own invoice only from a card settlement, which is refused while a
combined invoice is bound and retires any invoice the settlement still points
at, and a settled child is PAID and leaves the next combined invoice's children
(ledger §7). Two successor
writers meet the manifest key, and the loser writes nothing. A conflict no
retry reached (a crash between a release and its retry, or an old-colour
release) waits for the same payments-cycle sweep, which re-plans up to 1,000
primary conflicts a run from a random start and warns once with the number it
could not re-plan. The manifest key and the partial unique index on
invoice-family coverage leave one cover per component.
`primary-invoice-manifest-combined-cover.realdb.test.ts` races two sessions for
the recorder against the combined write (the recorder's insert waits on the
index) and against the release (held uncommitted while the recorder runs both
steps); the release between the recorder's two steps, and the release before
the recorder, are sequenced there, not raced. Two successor writers meeting the
key is covered by a unit test only.

Releases are insert-only, one per manifest (`skipDuplicates`). The deferred
`member_money_require_export_generation` refuses a later generation whose
predecessor is not wholly released, at commit; it reads, never locks.

## A credit note spent outside the app: global, then the member's credit ledger (#4219)

`convergeCreditNoteSpentOutsideApp` releases a booking's applied credit and writes
the funding lot down. Releasing applied credit changes what the booking owes, so
it is a settlement-money writer: it takes the global key (`INV-LOCK-002`: global,
then the member's credit-ledger key) and excludes the cancel, capture and refund
writers that take the global key as well as the credit writers that take the
member's. It re-reads the slice, the lot and the write-downs, and checks the
cancel-settled and deallocation-fence preconditions, under both keys. The Xero
read that confirmed the signal, and the allocations and payments it listed, happened
before the transaction, so no provider call is held inside it. That evidence can
go stale in the milliseconds between: if the treasurer reverses the outside spend
then, the routine writes down credit Xero has given back. The amount is capped by
the booking's slice, and the inbound mirror (#4270, below) is what
restores a reversed spend. There is no separate claim row: a repeat finds the
write-down already counted and writes nothing, and a concurrent run that lost the
race finds the booking converged or its slice already shrunk below what was refused. Registered in `advisory-lock-guard.test.ts`
(`convergeCreditNoteSpentOutsideApp#1`); proved against real PostgreSQL by
`credit-note-spent-outside-app.realdb.test.ts`. Since #4517 M5c it posts the
release (R10 give-back) and then the write-down (R22) under both keys; the
give-back takes the booking's `Payment` row inside the store, before the
routine's own `Payment` update.

## A credit note spent or un-spent in Xero: the member's credit ledger only (#4270)

`mirrorCreditNoteOutsideSpend` (`xero-credit-note-mirror.ts`) writes down the free
part of a funding lot Xero shows spent outside the app, and restores it when Xero
shows the spend undone. It adds one `ADMIN_ADJUSTMENT` row and one audit row; it
releases no booking's applied credit and moves no settlement money, so it takes the
**member's credit-ledger key and nothing else**, never the global key. That cannot
invert the converge's order (global, then member): a mirror and a converge on one
member serialise on the member key, and the converge's extra global key excludes only
the cancel, capture and refund writers the mirror does not conflict with.

| Step | Where |
| --- | --- |
| Xero read of the note | before the transaction (the webhook's own read, or the sweep's), no lock held |
| Member and lot chosen | before the transaction, from the note's single funding lot; more than one lot or member fails closed |
| `lockMemberCreditLedger(memberId)` | first statement of the transaction |
| Re-read under the lock | the lot, its slices, the net write-down, the balance, the outside spend, in-flight `APPLIED_CREDIT_ALLOCATION` or `APPLIED_CREDIT_DEALLOCATION` operations and the deallocation fence of every payment that holds a slice on the lot |
| Write | the row and its audit row, in the same transaction; none when nothing changes |

There is no claim row. The target is recomputed from Xero's list under the lock and
the rows are additive, so a second mirror (or a converge) that runs after the first
finds `delta = 0`; two that race queue on the member key and the second finds the
first's rows. `real-PostgreSQL` proof: `credit-note-outside-spend-mirror.realdb.test.ts`
(two mirrors, a mirror and a converge in both orders and at once, a credit writer
holding the member key, and a writer holding the global key that the mirror does not
wait for). It runs in a required PostgreSQL shard. The writers
that change a lot's free balance (the allocation engine's plan, a cancel's restore,
an admin adjustment) take the member key, so the mirror's free-credit and balance
reads under that key are exact. Since #4517 M5c the write-down posts R22 and the
restore reverses whole R22 batches under the same key; neither takes a `Payment`
row.

### The early warning reads only, and adds no writer (#4220)

`findCreditNotesSpentOutsideApp` (`xero-credit-note-spent-outside-flag.ts`) runs in
the repair check's load and the Xero health snapshot. It holds no lock, opens no
transaction and writes nothing. Its reads are not taken under the member key, so a
mirror, converge or allocation that commits while it runs can make one answer stale
by one change; it is advisory, and the next ask is fresh. The reading it judges is
merged onto the note's existing links by `reconcileXeroCreditNote` through
`upsertXeroObjectLink`: the same writer, the same links and the same top-level
`mergeMetadata`, with one more key, after the reconcile's one Xero read. Each
`upsertXeroObjectLink` runs in its own short transaction, never inside a caller's.
Ingest reads the kept reading first and skips a reading of an older change; that read
and the write are not locked together, because the reading is advisory and the
note's next event settles a race. No new advisory key and no new participant in the
lock inventory.

## Overpayment-backed credit: the hand-back, the spend and the return under the member's credit ledger (#5204)

Credit backed by a Xero overpayment or prepayment keeps one
`MemberCreditCashAllocation` slice per lot and booking (`INV-PAY-167`). Four
writers touch a slice. None adds an advisory key, and none holds a Xero call
inside a transaction.

| Writer | Transaction and locks | Claim |
| --- | --- | --- |
| The plan: `recordPlannedCashSlices` (`xero-cash-credit-slices.ts`) | the allocation engine's plan transaction, after its `lockMemberCreditLedger(memberId)` | the slice's held cents are set under the member key; the plan first refuses a draw that only cents still on their way back could fund (`assertCashReturnsLeaveEnough`), and after a captured cancel plans nothing the slices already answer for (`leftToPlanAfterCapturedRestore`). A cancel that came before the first plan has its cents handed back by `handBackRestoreAheadOfFirstPlan` in this same transaction, under the same member key, through `markCashSlicesReturning` |
| The hand-back: `markCashSlicesReturning` | the restoring transaction, never its own: a cancel or hold expiry after `lock(1)`, the lodge key and the member key (`restoreCreditFromBooking`), a give-back after the keys its caller already holds and the member key (`giveBackAppliedCredit`) | a guarded `updateMany` per slice moves held cents to returning, oldest slice first; the return record, the restored credit row and the one return operation commit with it (`INV-PAY-019`) |
| The spend stamp: `spendCashSlicesForBooking` (`xero-cash-credit-allocation.ts`) | no transaction and no advisory key, after the Xero allocation | a guarded `updateMany` on the slice's id, its generation and an empty allocation id; a lost claim writes nothing, and the repeat finds the allocation by its generation key |
| The return: `returnOneSlice` | a short transaction that takes **the member's credit-ledger key and nothing else**, after the delete and its confirming read and before any re-allocation | a guarded `updateMany` on the slice's generation, held cents and returning cents clears the returning cents and the removed allocation's id and raises the generation; a lost claim (a further hand-back landed meanwhile) writes nothing and allocates nothing, and the operation goes back to PENDING to read the slice again. Kept cents are then allocated and stamped exactly as the spend stamps (the row above) |

The return takes no global key (`INV-LOCK-001`): the booking's status and what
it owes were settled by the transaction that handed the cents back, and the
return only records that Xero now agrees. It cannot invert the order of a
writer that composes tiers (`INV-LOCK-002`: global, lodge, member), because it
holds one key.

Xero work on one payment runs one operation at a time without a lock. A spend
or a return that finds another `APPLIED_CREDIT_ALLOCATION`,
`APPLIED_CREDIT_DEALLOCATION` or `APPLIED_CREDIT_CASH_RETURN` operation RUNNING
on its payment goes back to PENDING; a return also waits for a RUNNING
`BOOKING_INVOICE` operation, since a card booking spends its slices from that
one. A modification credit note on the payment waits the same way while a
return is PENDING or RUNNING, and stops while one is FAILED or PARTIAL
(`findUnfinishedCashCreditReturn`), so no clearing note overtakes cents still
allocated in Xero.

A crash between the Xero call and the claim is safe: the allocation carries the
slice's generation in its idempotency key, the return reads the document before
and after its delete, and its claim comes before it allocates kept cents
again, so an allocation no slice has recorded always equals that slice's held
plus returning cents. A hand-back that commits
while a spend is mid-flight leaves the generation alone, so the spend's stamp
still lands, and the return, which waits for that spend's operation, then
removes the allocation by its recorded id.

No site is added to `advisory-lock-guard.test.ts`: its registry lists the
global-key sites, and these writers add none (`INV-LOCK-003`). Reconciled
against the member-key holders in the lock-family table and the Xero
cash-credit refresh, whose `XeroCashCredit` rows these writers read and never
write. Proved against real PostgreSQL by
`xero-cash-credit-allocation.realdb.test.ts` (crash checkpoints, a repeat under
a new generation, a refused return) and
`xero-cash-credit-spend-race.realdb.test.ts` (two bookings' spends of one lot at
once: the member key orders their plans, and the lot is never drawn twice).

## Converting an overpayment into credit: the member key, then the document's key (#5204)

Approving a conversion (`INV-PAY-173`) caps the new credit at the document's
balance in Xero less the credit already converted from it that Xero still
holds. The member's credit-ledger key is not enough on its own: a member merge
can leave one document's credit with two members, whose approvals would each
pass under their own key.

| Step | Where |
| --- | --- |
| Xero read of the document | `readConversionBeforeApproval`, before the transaction, no lock held; the read's start time is kept |
| `lockMemberCreditLedger(memberId)` | first statement of the approval transaction, as every adjustment's |
| Request re-read and status checks | under the member key |
| `lockXeroCashCreditDocument(id)` | after them, the last key taken; shared with the receipt stamp |
| Document | under both keys: the saved row read by `loadXeroCashCreditBacking` must match Xero's contact, date and total, or the officer is asked to refresh the list |
| Cap | under both keys: the same loader reads every lot and slice on the document, whichever member holds it, the slices and the holders before and after the lots until both reads of each agree; a slice whose allocation was stamped after the read began counts as unallocated; approved and pending own-money grants are held back, less deductions of their own credit, read again when a member merge may have committed under them |
| Claim | the request's guarded PENDING -> APPROVED `updateMany`, then the backed lot; no Xero operation is queued |

No global or lodge key (`INV-LOCK-001`): nothing here changes a booking or
settlement money. Order is global, lodge, member, then document
(`INV-LOCK-002`), and the receipt stamp takes the same member-then-document order. The writers that change what the cap reads are reconciled: a spend's
plan and a hand-back take the member key and only lower the credit Xero still
holds or leave it alone; a deduction of an earlier grant's credit also
lowers what the grant holds back (#5682), under the member key, and one whose
Xero correction is queued frees nothing until it completes; the spend's stamp and the return's clear land after
their Xero calls, so a stale read is either covered by the stamp-time rule or
reads Xero low, which only refuses more. An officer's backed deduction
(`reserveNotedCreditDeduction`, member key) only lowers it. A merge moves the
credit without changing the sum, but it takes only its two members' credit keys
(`tryLockMemberCreditLedgers`), never the document's, so one that does not
include the credited member can commit after the holders are read and before
their lots are: hence the second read of the holders (ALP-1212), which finds
the merged-away member gone.

**The saved document.** The loader checks the contact, date and total against
the caller's reading before looking for earlier grants, pending receipts and
possible duplicates (ALP-1278, ALP-1292). The refresh takes neither key, but
the loader uses the same row for the check and the search, so a refresh that
commits meanwhile cannot come between them. It can move the app's receipt itself, and it
never moves a used-up receipt off its old contact, so a receipt is found by its
saved contact or by the contact now linked to its member. The way out is a
refresh: the approval is then judged on the new details. Rejecting needs none. A
re-link or merge of members in the app writes neither contact, so it cannot make
the two differ.

The earlier grants have the merge's gap too. What was deducted from a grant's own
credit is found by the grant's member, and a grant that a deduction on the
document names stays in the reading after the contact is re-linked, so its
member's key may not be held. A merge that takes that member away leaves their
deductions unfound, and the advice to deduct is too high. A merge into that
member can add another member's deduction to a reading that has not seen that
member's grants or lots, and too little is held back from conversion. So the
loader counts those members' credit rows before and after the deductions and
then runs the same search for grants again. Any difference throws the reading
away (`earlierOwnMoneyGrantsByDocument`). So does any other new grant, or new
credit row of those members, which costs one more read. Both reads give up
after three attempts, and the officer is asked to try again.

The loader's other reads need no second look. The document's deductions and its
marks are found by document. A receipt's possible duplicate is also found through
the receipt's member, whose lot a merge can move. A conversion needs that only for
the credited member's own receipt, and a merge of that member needs the key the
approval holds; the finance page shows it at the next load. A receipt still
being recorded is found through the contact's member, but a merge leaves the
merged-away member's contact linked to nobody, so the reading is the one after
the merge.

Every reader of the backing gets both merge checks: conversions, marks and named
deductions, each at request and approval, the finance page, and the adjustment
request lists (`member-credit.ts`). An officer's request or approval passes its
contact, date and total too (`documentBackingForOfficer`). Only a mark or named deduction whose
document Xero no longer holds open has none to pass, and neither adds credit.
The finance page and the lists judge only saved rows, so they have no second
reading to compare. They hold no key; when the reading gives up they still load,
without the figures it gives.

Registered in `advisory-lock-guard.test.ts`'s scoped
inventory (`INV-LOCK-003` registers only global-key sites). Proved against real
PostgreSQL by `xero-cash-credit-conversion-race.realdb.test.ts`: two approvals
at once that fit, two that do not (one is refused, nothing is over-converted),
and an approval that waits while another transaction holds the document key;
by `xero-cash-credit-own-money-grant.realdb.test.ts`: an approval whose document
moved to another contact in Xero, with and without a grant, or whose date or total was
corrected there, before and after a refresh;
and by `xero-cash-credit-holder-merge-race.realdb.test.ts`: a merge committing
between the two reads, against an approval, a request and the finance page; the
same merge refused while either of its members is being credited; a merge of an
earlier grant's member, away and into, against a named deduction's approval, a
conversion's and the finance page; and a merge at every attempt, which changes nothing of the
request.

**An own-money grant against a conversion.** All earlier own-money grants,
including receipt grants, hold back their amount, less deductions of their own
credit, on older documents. In the
opposite order the approver confirms that open or converted documents are
other money. Approval compares the displayed documents and amounts again
under the member key, before recording the confirmation and the grant. Proved by
`xero-cash-credit-own-money-grant.realdb.test.ts`.

## Marking an overlap as sorted in Xero: the member key, then the document's key (#5682)

`INV-PAY-187`. A mark says finance already settled in Xero the overlap between
an earlier own-money grant and an overpayment. It writes no credit, journal
entry, Xero operation or notice, but it ends advice to deduct, so it must not
be approved beside a deduction of the same duplicate.

| Writer | Locks and claims |
| --- | --- |
| Request (`createAdminAdjustmentRequest`) | `lockMemberCreditLedger(memberId)` first, as every adjustment; checked against the last refresh |
| Approval (`reviewAdminAdjustmentRequest`) | Xero is read before the transaction, no lock held; the member key first; the request re-read; `lockXeroCashCreditDocument(id)` last; no pending deduction for the member or for any holder of the document's converted credit, or that names the grant; a saved contact, date and total that are the ones Xero gave, as for a conversion; a reading the queue would judge (`readingIsSettled`); no more than `duplicateAdvice` lets a mark name at the fresh balance; then the guarded PENDING -> APPROVED `updateMany` and the audit row |
| Withdrawal (`withdrawOverlapMark`) | the member key, then an `updateMany` guarded on APPROVED and not withdrawn, and the audit row. No document key: it frees nothing to convert |

No global or lodge key (`INV-LOCK-001`): no booking or settlement money
changes. Order is member, then document (`INV-LOCK-002`), and no key is new.

- **Two officers on one mark.** The second waits on the member key, then finds
  the request no longer PENDING.
- **A deduction or a conversion against a mark.** The later waits on the member
  key and reads again. A mark approved after the deduction is refused, because
  the advice has gone.
- **Two members on one document** (after a re-link). They hold different member
  keys, so the later approval waits on the document key. The pending-deduction
  check runs before the backing is read, so another holder's deduction is seen
  either as waiting or as made. A deduction another holder asks for after that
  check is not seen; its own approver decides it with the mark on record.
- **A correction completing or cancelling** takes the grant's member key. Only
  completion adds room to convert. A member merge between the Xero calls moves
  the correction, so the worker reads its holder again under each key it takes.
  A changed holder ends the transaction with nothing written, and a new one
  starts on the new holder's key, so the two keys are never held together. After
  three changed holders the operation fails and can be retried. Cancel refuses
  instead (ALP-1206).
- **A deduction that names the duplicate** is a waiting deduction like any
  other here, and its own section below covers the other order.
- **A refresh** takes no member key. Approval uses its own Xero reading.
- **A member merge** try-locks both members' credit keys before it moves
  anything and holds them to commit; a busy key fails the attempt. So nothing of
  the marked grant's own member moves under an approval or a withdrawal. Another
  holder of the document's credit can be merged meanwhile, so one statement finds
  the holders and their pending deductions, and the backing's holders and other
  earlier grants are read again as a conversion's are (ALP-1212). An approval that
  waited on the merged-away member's key then finds the request on the other
  member and is refused, and the officer reviews it there.
- **A booking's use of the document, or its return.** The use is stamped on its
  slice without a key. A return is marked on the slice before Xero changes and
  cleared after, each under the credit holder's member key, so Xero's balance
  moves in between. So a mark is refused when a slice changed at or after the
  reading, or credit is still returning (`member-credit.test.ts`). Do not pass
  `allocatedSince` here as a conversion does: it would count a spend already
  out of Xero's balance as still there and let the mark through for too much.
  A spend made in Xero before the reading and stamped only after the approval
  is not seen, as on the page; the mark can be withdrawn.

Registered in `advisory-lock-guard.test.ts`'s scoped inventory
(`INV-LOCK-003`). `xero-cash-credit-duplicate-warnings.realdb.test.ts` races on
real PostgreSQL a mark against a second approval, another mark, a deduction, a
correction completing or cancelling, a conversion, another member's approval on
the same document, and a refresh saved while the approval waits. A booking's use
or return and a member merge are not raced there: they rest on the checks and
keys above, and on the backing's own merge races in
`xero-cash-credit-holder-merge-race.realdb.test.ts`.

## Deducting a duplicate by name: both members' keys, then the document's key (#5682)

`INV-PAY-187` (ALP-1205). A deduction that names a grant and a document takes
only credit converted from that document, and answers the advice for that grant
on every document. The member it is taken from and the grant's member differ
when the document's contact was linked to somebody else after it was converted.

| Writer | Locks and claims |
| --- | --- |
| Request (`createAdminAdjustmentRequest`) | the grant's member is read before the transaction; `lockMemberCreditLedgers` takes that key and the request's member's, sorted, first; the request's own key is looked up again, so a copy sent at the same time is a replay; then the checks below against the last refresh |
| Approval (`reviewAdminAdjustmentRequest`) | Xero and the grant's member are read before the transaction, no lock held; both member keys, sorted, first; the request re-read; `lockXeroCashCreditDocument(id)` last; the checks below at the fresh balance; then the guarded PENDING -> APPROVED `updateMany`, one backed deduction row, its journal entry and the audit row |

The checks (`assertNamedDeductionFits`): the grant is still on the member whose
key is held; the document's saved contact, date and total are the ones Xero
gave, as for a conversion; no mark on the grant waits; no other deduction waits for either
member or for any holder of the document's converted credit, or names the
grant; no approved mark on the document names money Xero still holds; and the
amount is within `namedDeductionCapCents`, which leaves out a booking's use the
app has not recorded. A mark beside an approved named deduction on its document
is checked the other way round: only for money that left Xero beyond that
deduction (`duplicateAdvice`). Both run again at approval, under the document
key, so the later of the two is the one refused. No global or lodge
key (`INV-LOCK-001`): no booking or settlement money changes. Order is member,
then document (`INV-LOCK-002`), and no key is new.

- **Why the grant's member's key too.** It serialises a second named deduction
  or a mark of the same grant, and a conversion on another document of that
  member the same answer reaches. The document key alone would not: those can
  name another document.
- **Against an ordinary deduction or a booking's use of the credit.** Both take
  the holder's member key, so the later one reads what is left. A named
  deduction is then refused when the document's credit is short.
- **Against a conversion or a mark.** The later waits on a member or the
  document key and judges the backing again.
- **A member merge** try-locks both members' credit keys and holds them to
  commit. An approval that waited finds the grant or the request on another
  member and is refused; the officer reviews it there. The member of another
  earlier grant on the document may be neither of the two whose keys are held,
  so a merge of theirs can commit during the check: the backing then reads the
  grants again (ALP-1212), as for a conversion.
- **No deadlock of waiting requests.** An ordinary deduction is never refused
  for a waiting named one, and any waiting request can be rejected. Two named
  ones can wait together after a merge, or when two holders ask at once: each
  is refused for the other until one is rejected.
- **No entry nobody can clear.** Each refusal beside a mark or another named
  deduction tells the officer the way out: settle it in Xero, wait for a
  booking's use to be recorded, or withdraw the mark, deduct by name what the
  page asks, and put back what the deductions took beyond the duplicate.
  `xero-cash-credit-duplicate-model.test.ts` follows that way out from random
  sequences on one overpayment, or on two that one grant covers. Putting credit
  back beside another overpayment or an app receipt is in
  `xero-cash-credit-duplicate-warnings.realdb.test.ts`.
- **What it cannot see.** A deduction another holder of the credit asks for
  after the check is not seen; its own approver decides it with this one on
  record. A booking's use of the document that Xero shows but the app has not
  stamped yet reads as money gone, so the advice can be too high by that much;
  this takes only the advice less that use. A named deduction cannot be
  withdrawn: finance applies that amount by hand in Xero for the member.

Registered in `advisory-lock-guard.test.ts`'s scoped inventory
(`INV-LOCK-003`). `xero-cash-credit-duplicate-warnings.realdb.test.ts` races it
on real PostgreSQL against a second approval, a second request, its own request
sent twice, a mark of the same grant, a mark of another grant on the same
document, a conversion and an ordinary deduction, holds each key in turn, and
moves the grant to another member while an approval waits. A booking's spend and
a merge of either member are not raced against it; they hold the same member
key. A merge of another earlier grant's member is, in
`xero-cash-credit-holder-merge-race.realdb.test.ts`.

## A member's own money as a Xero receipt: the owner's key, then the document's key (#5527)

`INV-PAY-174`. Four writers, none with a global or lodge key (`INV-LOCK-001`:
no booking status or settlement money changes):

| Writer | Locks and claims |
| --- | --- |
| Request (`createAdminAdjustmentRequest`) | `lockMemberCreditLedger(memberId)` first, as every adjustment; the mapping read and its refusal run before the transaction |
| Recovery (`recoverOwnMoneyReceipt`) | Take the member key, re-read owner and unstamped lot, claim the observed FAILED/PARTIAL row by status and version. Check Xero outside the transaction. Retake the member key and re-read the lot and spend. A withdrawal first claims the lot with a guarded `updateMany` (owner, unstamped, not converged); then the generation change or withdrawal is guarded with `ownRunningClaim`, and the deduction and audit commit with that transition. A refusal before commit puts the row back to its earlier status and message, guarded on the claim. No document, global or lodge key. |
| Approval (`reviewAdminAdjustmentRequest`) | the member key first; the receipt account's code is read before the transaction; after the guarded PENDING -> APPROVED `updateMany`, one transaction writes the lot and its one `OWN_MONEY_OVERPAYMENT` operation, so two approvals write one of each |
| Worker (`createOwnMoneyOverpayment`) | outside every transaction: the Xero search, the create, the two links and the snapshot row (found, created, or given the lot and bank transaction by a guarded `updateMany` where unset), so its id is known before any lock and no row write lock is carried in. Then one transaction: the claim is re-checked (`ownRunningClaim`), `lockMemberCreditLedger(owner read before)`, `lockXeroCashCreditDocument(row id)`, the lot re-read (owner unchanged, else retried), no other lot on the document, the guarded null -> id stamp, and the completion under the same claim, all or nothing |

Approval re-reads the displayed cash documents under the member key before its claim; a conversion that won the key invalidates the displayed confirmation.
Order is member, then document (`INV-LOCK-002`), as the conversion's approval
takes them; no writer takes them the other way. A lost claim writes nothing
locally. A merge between the read and the lock fails the operation; officer Retry takes the new
owner's key; a receipt not yet posted follows the new owner's contact, and
one already posted on another contact ends PARTIAL: a posted receipt is never
moved. The conversion's cap reads, under the member key, a
lot waiting for its receipt on the document's contact (refused) and, under the
document key, the receipt's identity (refused), so in either order of the stamp
and a conversion of the same document only one lot is ever backed by it. The
spend planner, deductions and the opening-credit reversal read the waiting lot
under the member key they already hold and refuse it. The stamp is a new site for the two existing
keys (`INV-LOCK-003`); the stamp's order is pinned in
`advisory-lock-guard.test.ts`. Reconciled with #5641 (conversion, its earlier
grants and the cash slices) and #5647 (shared-note owner recounts, which no
receipt passes through). Proved by `xero-own-money-receipt.realdb.test.ts`:
both orders, both together behind a held member key, replays, a lost reply,
and a moved lot.

## A request for released credit: the recovery claim, and one global-key close (#4253)

The card request for credit released by `convergeCreditNoteSpentOutsideApp` is
raised by the recovery runner (`credit-release-ask.ts`) under the same claim the
ordinary additional-ask replay holds (`holdAdditionalIntentRecoveryClaim`): the
Stripe intent is minted first, outside every lock, under a key that names the
release; the request's row, its audit row and the cancellation rows of the asks
it supersedes are written in one claimed transaction; the supersede cancels run
after it. It takes no advisory key of its own; since #4442 the claim hold it
shares takes the global key, then the `Payment` row, before the recovery row
(`lockAdditionalAskQueue`). A cancel that commits between the
runner's ended-booking read and its row write is caught by the second read
(`INV-ADDPAY-044`), which retires the request.

The Xero payment (`credit-release-xero-payment.ts`) is a sweep that writes no
local row except the `XeroObjectLink` the existing payment writer creates; it
holds no lock and reads Xero outside any transaction. A repeat is harmless
because the Xero idempotency key is stable, and the retry cap bounds the
operation rows a failing payment can create. #4380: for a late capture it
first reads the late-capture decision without a lock; a decision committed
after that read is answered by the receipt verdict, which reads the sweep's
link under its callers' own order, and a stand-down writes nothing, so the next
run sees a keep, close or reopen. Once a late capture is recorded, the
follow-up (`answerKeptLateCaptureRefunds`) runs after the Xero call returns
and takes only the approval task's row, in its own transaction; it adds no key.
The late-capture record is read again after recording, and each run asks the
follow-up again of recorded late captures refunded since, so one lost to a
crash is made up. The webhook commits a capture before it raises its task, so
the sweep waits for a capture that landed after the cancel (its marker or the
cancel's claim on the intent) until its record exists. Remaining window: a
capture with neither is not yet known as late; the sweep may record it, and
its refund then gets its note.

The backlog batch (`runCreditReleaseBacklog`) is the same enqueue with a ceiling, one more
read of two `XeroSyncCursor` rows and one audit write; it takes no lock and no claim, and a
release it has taken is never taken again because the enqueue keys on the release
(`INV-ADDPAY-050`). The row is inserted once (`createAdditionalPaymentIntentRecoveryOnce`,
`ON CONFLICT DO NOTHING`), and a pass counts and audits only the rows it inserted, so two
overlapping payment cycles (the cron leader and a manual run) can each take up to `perRun`
releases but never the same one, and never write two batch rows for one release. The reminder chase for these requests (`INV-ADDPAY-048`) changes only
the stamp boundary of the existing guarded claim in `cron-additional-payment-reminders.ts`
(the slot's start, or half an interval before now, whichever is earlier). The Xero invoice
read and the bank-transfer offer that decide whether a released-credit reminder goes
(`credit-release-reminder-gate.ts`, `INV-ADDPAY-051`) run before that claim and outside any
transaction, in the cron and in the manual re-send alike; a withheld reminder claims nothing,
and its one audit note is written outside any lock. A release merging into an unpaid edit
request (`INV-ADDPAY-052`, #4491) takes nothing new: its merge decision is read before the
Stripe mint and again inside the claim's existing transaction, after the `Payment` row lock
and the sizing fence, with a change throwing to retry; the supersede and the invoice move
then run as for every superseding minter (`INV-PAY-140`). Stated limit, shared with every
superseding minter: the move passes over the superseded edit ask while its cancel is still in
flight, so if the immediate cancel fails and the edit's invoice is old enough for the
waiting-invoice reaper, the reaper can retire it before the cancel lands (#4665). A release that cannot merge, waiting behind an unpaid edit
request, goes back through the recovery runner's one failure write
(`markPaymentRecoveryOperationFailed`), fenced on the attempt its worker holds, with that
attempt handed back; it takes no lock and changes no money.

Closing a request Xero shows paid (`credit-release-ask-close.ts`) is a
settlement-money writer: it cancels the card payment at Stripe first, outside
any lock, and leaves a succeeded or processing intent alone. It then takes the
global key and the `Payment` row lock (`INV-LOCK-001`: the global key alone, then the row), fences the
request row (unpaid, unwithdrawn, and carrying exactly what it carried when it was read)
with a status-guarded `updateMany`, and writes the bank-cash row in the same transaction; a
lost fence writes nothing. A request that carried earlier ones is closed only when every row
it carried is a credit-release request (read before the provider call; carried rows never
change once carried, and the re-read requires the payment still to name this request as its
live ask, so nothing can have been folded in since). Registered in `advisory-lock-guard.test.ts`
(`closeCreditReleaseAsksPaidInXero#1`).

## Credit restoration: exactly-once is now STRUCTURAL (#1636)

`restoreCreditFromBooking` (`member-credit.ts`) restores a cancelled booking's
applied credit by inserting one `CANCELLATION_REFUND` row. As of **#1636 (landed)**
that row carries a **nullable-unique `restoredFromBookingId`**, and the insert
goes through `createMany({ skipDuplicates: true })` (`INSERT ... ON CONFLICT DO
NOTHING`). So **at most one restore row per booking can exist REGARDLESS of the
caller's lock granularity** — a duplicate inserts nothing and returns 0, never a
second credit, and never aborts the caller's transaction. This removed the old
cross-path dependence on all restore callers sharing `lock(1)`: moving a
credit-restoring path to a different lock can no longer double a restore.

Each cancel path's restore runs under `lock(1)` (and its lodge lock, where it
takes one) and its status-guarded claim remains the *primary* single-flight (the
claim, not a description string, guarantees the surrounding side effects run
once); the unique key is the structural backstop underneath it. The orphan-heal
restore is the exception: it holds the member key only. Inside a transaction
`restoreCreditFromBooking` takes the **per-member credit ledger lock** itself,
before it reads the applied rows (#3792), so the order is global → lodge →
member at every caller, none takes `lock(1)` or a lodge lock after it, and a
caller already holding the member key re-enters it. That is what lets the
inbound repair below trust the restore row it reads: a restore in flight holds
the member key until it commits. **The member key comes before the `Payment`
row**, too: the inbound repair takes the member key and then updates
`creditAppliedCents`, so a caller that locked or wrote the `Payment` row first
and then waited for the key would deadlock against it (reproduced as `40P01`,
#3792). The four restore callers that touch the row (the paid cancel before
`lockPaymentForRefundedTotal`, the pending cancel before its `Payment` write,
the settle before its `Payment` upsert, and the inbound reconcile before its
receipt write) therefore take the member key explicitly, right after their
lodge key. The settle and the inbound reconcile read the owner that key names
**after** the lodge key, and their restore reuses that same id, so it never
takes a second member key after the `Payment` row. A merge tries the owner's
credit key before it moves a booking, but takes neither `lock(1)` nor, for every
booking, its lodge key: the credit key is what keeps the two apart, and an owner
read earlier can name a member the booking no longer has.
The caller set and both orders are pinned by
`bed-allocation-lock-topology-contract.test.ts`, and the interleaving is proved
against PostgreSQL in `ib-capacity-cancel-credit-restore.realdb.test.ts`. The Xero inbound applied-credit repair
(`xero-inbound/credit-note-repairs.ts`) takes the **per-member credit ledger
lock** (not `lock(1)`) so its `BOOKING_APPLIED` writes mutually exclude the
credit spend engine, which takes the same key. Under that lock it also reads the
booking's restore row: for a booking whose applied credit was already restored,
a provider allocation change in either direction (a de-allocation that would
credit the member, or a raise that would debit them) writes no `BOOKING_APPLIED`
row. After commit it is alerted (`notifyXeroSyncError`,
`applied-credit-restored-booking-allocation-change`) and recorded as a critical
`xero` audit row (`xero.allocation.restored-booking-change-refused`, one per
booking, note, direction and amount), because the email alert is throttled to
one an hour across every Xero error type. No cancel path's restore can be paid
twice or charged back (#3792, `INV-PAY-019`). The orphan-heal repair
(`orphaned-applied-credit-backfill.ts`) also takes the per-member credit ledger
lock and re-derives an "already restored?" predicate.

### Send-bookkeeping on `Payment` → deliberately NO lock (#2350)

`Payment.additionalReminderSentAt` and `Payment.additionalFinalReminderSentAt`
are the only `Payment` columns written outside `lock(1)`. The two writers are
the additional-payment chase cron
(`src/lib/cron-additional-payment-reminders.ts`) and the admin re-send
(`src/lib/additional-payment-resend-service.ts`), and both write **only** those
two columns: no money, no status, no lifecycle. They record "this member has
been emailed about this obligation", so they join no lock cohort — taking
`lock(1)` would serialise a three-hourly mailer behind every cancel, capture and
settlement in the system for no invariant.

Single-flight comes from the guarded `updateMany` instead: the claim re-states
the full owed test (booking status included), pins the exact
`additionalAmountCents`, requires no ADDITIONAL `PaymentTransaction` newer than
the episode being chased, and requires the stamp to be unset for that episode.
Two runners racing therefore leave one winner, and a money writer landing in the
read→claim window makes the claim match nothing rather than producing an email
about a stale obligation. Nothing else reads these columns for a money decision,
so a stamp written concurrently with a locked money write cannot corrupt one.

## Membership cancellation credit notes: one per INVOICE, structurally (#2400)

`createXeroMembershipCancellationCreditNote`
(`membership-cancellation-xero.ts`) credits a subscription invoice's **whole**
remaining balance, and since #2400 it does so only when the leaving member is
the last member that invoice still covers. A family invoice covers several
members, so several different cancellations can each reach that state — and the
outbox's claim is **per operation**, not per invoice. Two overlapping drains
(the approval kick is unawaited, and the reviewer is told to approve a whole
family in a burst) could therefore run two siblings' credit notes at once, both
read an empty covered set, both read the same `amountDue`, and both create a
full-balance credit note. Xero cannot dedupe them: the idempotency key is built
from the *subscription*, so the two keys differ. One allocation lands and the
other is rejected as an over-allocation, leaving unallocated credit on the
family's contact.

The single-flight is a **unique-key claim, not a lock**, following the #1636
credit-restore precedent above: before any Xero call the writer inserts one
`XeroObjectLink` row keyed on the invoice —
`(localModel "MembershipCancellationSubscriptionInvoice", localId <invoiceId>,
xeroObjectType "INVOICE", xeroObjectId <invoiceId>, role
"MEMBERSHIP_CANCELLATION_CREDIT_INVOICE_CLAIM")` — through
`createMany({ skipDuplicates: true })`, i.e. `INSERT ... ON CONFLICT DO
NOTHING`, so the second inserter matches zero rows. The row's metadata records
which subscription holds the claim, so a **retry of the same subscription**
proceeds (and Xero's own idempotency key, identical across that subscription's
retries, dedupes the credit note); a **different** subscription runs no side
effect at all and completes SUCCEEDED with
`skipped: invoice_credit_claimed_by_other_cancellation`.

An advisory lock was rejected deliberately, and this is the reasoning to keep:
the side effect being serialised is a sequence of Xero API calls, and
`pg_advisory_xact_lock` is transaction-scoped, so covering them would mean
holding a transaction open across provider calls — the shape AGENTS.md's
concurrency checklist forbids. No new advisory-lock family is introduced, no
existing key changes, and the claim commits before the first provider call, so
nothing here composes with the booking/capacity/credit cluster.

The claim is taken **only** on the branch that is about to credit (nobody else
covered). A cancellation that skips because other covered members are staying
must NOT claim, or it would fence the sibling who will legitimately credit the
invoice later.

Losing the claim is conservative in the right direction: if the winner
ultimately fails, the invoice simply keeps its balance, and the #2392
archive re-check then refuses to archive the contact over it — that re-check
reads the credit operation's **recorded outcome**, not a recomputed "would this
credit?", precisely so a one-shot operation that already skipped can never
excuse the invoice again.

## Closing a dead card refund as paid another way (#3372)

`closeCardRefundPaidAnotherWay` (`src/lib/card-refund-paid-another-way.ts`)
closes a card refund recovery row whose retries are spent, because the treasurer
paid the member back another way, and records the money with
`applyLocalRefundAllocation`. It is a settlement-money transition, so it takes
`lock(1)` first (`INV-LOCK-001`): it moves a payment's `refundedAmountCents`
and closes a refund debt in one commit, and every edit, acceptance, paid cancel
and refund appeal reads those two separately to size a refund net of what is
promised back. Under the key it re-reads the row, refuses a row that is not
dead (a status the worker would claim, with `attempts >= MAX`), and then takes
the **Payment row** (`lockPaymentForRefundedTotal`) BEFORE it reads the
payment (#3924 round 4, C1). Every refunded-total writer without `lock(1)` -
every Stripe refund recorder, and a cancellation hand-back's completion - takes
the Payment row first, so the owed figure the close checks the amount against
cannot change between that read and the allocation. A refund recorded while the
close waits for the row is read by the close, which then refuses an amount the
refund already covered. Under the row the close also compares what is owed with
the figure the treasurer chose against (`expectedOwedCents`, #3924 round 7,
C7) and refuses a moved one with a 409, so a full or part answer is never
applied to a figure nobody saw; the page refreshes and they choose again. Under
that same Payment row a close `paidAnotherWayRefusal` rejects is also a 409
with no hand-back (#4492): no new lock and no change to this order (`INV-LOCK-001`). The
order is `lock(1)`, then the Payment row, then the allocation, which takes the
row it already holds. The claim is a status-guarded
`updateMany` before any money moves; a lost claim writes nothing. "Paid another
way" also holds that claim to the `lastError` it read (`INV-PAY-186`), so a row whose
words a failed refund has since changed is refused. The same claim, held to the
plan it read, names on each unmarked slice the refund the owed figure counted
there (`countedAtClose`, `INV-PAY-190`), so the bank's part stays readable after
an officer's later answer. The close's
hand-back task and ledger line are written in the same transaction. When the
card note covers some of the close (#4369, `INV-PAY-151`), that same
transaction also inserts two outbox rows — the Stripe reversal invoice and the
bank note — after the record and the money line, under the locks already held
(`lock(1)`, then the Payment row). No new advisory key (`INV-LOCK-002`). A
lost claim writes neither row. The provider calls stay in the workers, after
commit. The worker
never claims a dead row, and the Xero note is an outbox row kicked after the
commit, so no provider call runs under the key. A late capture's refund also
takes the approval task's row (`lockKeptLateCaptureTask`, #3924 round 6) after
the Payment row and before it reads the capture's Xero receipt, because the
receipt's worker writes that receipt's link under the same row (the kept
late-capture task row, above). Order: `lock(1)`, the Payment row, the approval
task's row. Under that row the close also puts a receipt row that failed before
reaching Xero back from FAILED to PENDING, with a status-guarded `updateMany`
(#3924 round 7). An officer's retry or resolve takes no task row, so a claim
that matches nothing is re-read (round 8): a resolved or withdrawn row means the
plan no longer holds, and the close refuses with a 409 and commits nothing. A
FAILED row that may have reached Xero - its Stripe payment linked, or
`createInvoices` attempted (`keptReceiptMayHaveReachedXero`) - is never put
back to run, by the close or the repair tool; it waits for an officer. The
worker then queues a waiting close's note in a second
transaction under the same row (#3924 round 7, C9), so a note failure fails the
worker's row with the link standing and its retry runs only the note step,
which queues a close's note at most once. A change's supplementary invoice sent
for the capture runs the same note step after its row completes (round 8,
`queueWaitingPaidAnotherWayNote`), in a transaction of its own under the same
row, reading the receipt under it; a failure there is logged, never failing the
sent invoice, and the nightly credit check re-runs the step for any
payment whose closes' notes do not cover them (round 9), as the repair tool's
`QUEUE_PAID_ANOTHER_WAY_REFUND_NOTE` does (round 8): each queues a note never
queued, and neither retries a failed one. A row that may have reached Xero is
reported to the close as held for an officer, never as queued (round 9). None
of these transactions writes the Payment row: a paid-another-way note always
takes the refund-note enqueue's stepped path, which only reads it (C8), and is
sized by the close's record less its own notes (`readPaidAnotherWayCloseShare`,
round 8). A double click queues on the key and the second reads the row
closed; a refund recorded mid-close gives a 409
(`card-refund-paid-another-way.realdb.test.ts`). Registered as
`lockDeadCardRefundRow#1` (the lock all three settlements of a dead row share
since #4368).

A refund Stripe made before the close - the request whose answer was lost - can
still be recorded after it, by the `charge.refunded` sync. No lock can stop
that: the money already left Stripe. It is attributed by when Stripe made it, so
it stays the closed row's own, never an older open row's same-amount slice, and
the stuck-states page lists the close as paid twice (#3924 round 5,
`cardRefundSentAfterPaidAnotherWay`). Both ends of the close's window read
Stripe's clock, the raise floored to its second (round 7, M3).

**Marking a paid-twice row Resolved** (owner, 9 Oct 2026;
`resolveCardRefundPaidTwice`, `src/lib/card-refund-paid-twice.ts`) moves no
money and touches no Xero, so it joins no lock cohort. It is one
status-guarded `updateMany` on the close's record, guarded on the resolution
the record carried when read, with its audit row in the same transaction; a
second click or a second treasurer matches nothing and is refused with a 409
(`card-refund-paid-another-way.realdb.test.ts`). Nothing else writes that
column of a close's record. A Stripe refund recorded after the dialog opened is
not stopped by any lock either, so the request carries the card figure the
dialog showed (`expectedRefundedByCardCents`, round 8) and a different figure
is a 409: a refund the treasurer never saw is never marked resolved.

## Settling a dead card refund without money: "Nothing left owed" and "Try the card again" (#4368)

`closeCardRefundNothingLeftOwed` and `tryDeadCardRefundAgain`
(`src/lib/card-refund-dead-row-actions.ts`, `INV-PAY-149`) are the other two
settlements of the row "Paid another way" closes. Neither moves money, but each
changes whether a refund debt is open, owed or in flight, which every edit,
acceptance, paid cancel and refund appeal reads to size a refund, and each must
exclude "Paid another way" on the same row. So all three take one helper,
`lockDeadCardRefundRow` (`src/lib/card-refund-dead-row-lock.ts`, #4368 review
D), each with its own refusals: `lock(1)` first (`INV-LOCK-001`), the row
re-read and refused unless dead, then the Payment row
(`lockPaymentForRefundedTotal`) BEFORE the payment is read. Every
refunded-total writer without `lock(1)` - every Stripe refund recorder, and the
failed-later writer inside it - takes that row first, so the owed figure, the
recorded refunds and the payment's other card refund rows cannot move between
the read and the claim. Then one status-guarded `updateMany`
(`deadRowClaimWhere`): dead (`deadCardRefundOperationWhere`) and on the plan
read (`onPlanWhere`). A close moves the row to SUCCEEDED and the re-arm to
PENDING with its attempts reset, so of any two settlements of one row the
second matches nothing and writes nothing; a write under the Payment row alone
that lands between an action's read and its claim fails the claim too. The
audit row is written in the same transaction; no journal posting or provider
call of these two runs under the keys. #5535 (`INV-PAY-147`): "Nothing left
owed" writes `madeRefundId` in that same claim, on each slice that one recorded
refund of its cents fills, so the resend preflight, which reads the payment's
rows under the same Payment row, sees that this debt used that refund. #4851: `closeGroupCardRefundPaidAnotherWay`
and `tryOrganiserChildCardRefundAgain` take this same helper and this same
claim (`accept` `either-group` and `organiser-child`). The order is unchanged
and no advisory key is added. Stripe is read before the transaction. Registered
as `lockDeadCardRefundRow#1`.

#5268 (`INV-PAY-169`): the developer repair `repairDeadCardRefund`
(`src/lib/card-refund-dead-row-repair.ts`, run by
`pnpm run card-refund:dead-row-repair`) is one more caller of this helper and
this claim, for procedures A and B, dry run included. It reads Stripe and the
booking's Xero dry run before the transaction, re-reads the row, the payment
and its charges under the keys, and decides on that read. Procedure A's claim
also names the amount it read, which the new amount is worked out from, so an
amount that moved while it waited for the Payment row is never written over.
It makes no
provider write and touches no refunded total. Its one journal write (review
finding 1) is `planDeadCardRefundDebtLowering`: decided under the same keys
before the claim (the claim changes the rows it compares), posted after it in
the same transaction, so a lost claim posts nothing. It takes the Payment row
again (`lockMemberMoneyPayment`, already held) and reads the debtor plainly, so
no booking row is taken after the Payment row (`INV-LOCK-002`).
Procedure C reads without a lock and writes nothing. No advisory key, order or
registered site is added (`INV-LOCK-001` to `INV-LOCK-003`).

The re-arm sends nothing itself. The runner claims the row as any other, and
its preflight (`INV-PAY-145`, below) reads Stripe outside every transaction
before a slice is sent - but it adopts a refund only by its slice key
(`INV-PAY-147`), and a re-arm runs outside Stripe's 24-hour key window, so a
re-armed row is NOT as safe as one on its original retries. Where the app
cannot show a new request would not pay twice, the re-arm refuses (#4368
review A, B): while ANY refund Stripe failed later is on the payment, open or
paid (#4492: once it is re-sent and paid the given-up row reads owed again);
where the row's last failure says Stripe may have refunded; where what the
runner would send - every plan slice not marked `madeRefundId`, whole - is not
exactly the row's own unsent figure the treasurer confirms, or the row keeps no
plan (review F1: a slice a recorded refund filled but nobody marked would be
sent again) - except a superseded intent's refund with no plan, whose runner
sizes one request on its charge's ledger, read under the Payment row, and so
never sends more than the row owes (review S1) - trusted only while every
refund the owed figure gives the row is one its own request made, by Stripe's
listing: another door's, once failed later, would be owed on a row of its own
while the ledger handed its headroom back (review R1); and where Stripe lists a counted refund this booking's same kind
of refund made with no slice key that no slice is marked with
(`unadoptedOwnStripeRefunds`). That list is read before the transaction
through the preflight's own bounded read (`listRefundsOnCardCharge`); one it
cannot read refuses, and a plan that moved since it was read is refused under
the locks (review F4). The
failed-later writer raises its rows under the Payment row, so that check and
the raise are ordered. STATED LIMIT: a refund another door made for the same
money that the owed figure does not match to this row, failing later while the row is still open,
is owed again beside the live row. A re-arm does not answer it; the dead
row's bank close is refused instead (#4492). One made on a plan-less
superseded row's charge after the re-arm commits, which the owed figure then
counts as the row's progress, no longer reaches a send: the runner holds the
row first, by this same rule (#4858, below). Proven by `card-refund-dead-row-actions.realdb.test.ts`: a re-arm and a
"Paid another way" close queued behind a held `lock(1)` in both orders, a plan
or status moved under the Payment row, "Nothing left owed" against a refund
arriving and against it failing later, a paid failed-later row and an
unmatched own refund refusing the re-arm, and the runner's preflight after a
re-arm.

## A refused card refund's re-plan: fenced writes, no advisory key (#4083, #4096, #4103, #4144)

A card refund Stripe answers `failed` or `canceled` (`INV-PAY-128`) adds these
writes to a `PaymentRecoveryOperation`, all lock-free and each fenced in its
own `where`, because none moves booking status, capacity or a payment's
refunded total (`INV-LOCK-001`), and none runs inside a transaction with the
Stripe call:

- **The runner's re-plan** (`refundPlanOrRetryRefusals`) writes the plan
  (never the amount) only while the row is `PROCESSING` under the attempt's
  own `processingStartedAt` - the reaper's fence. A lost fence moves nothing; the
  next attempt reads the same refusal back and moves it then.
- **A pre-persisted door's re-plan** (`keepRefusedPrePersistedRefundOwed`:
  the cancellation, since #4103 the edit financial review, the
  late-capture approval, the duplicate capture and the capacity race, since
  #4992 a booking edit's own-card refund, and since ALP-921 an approved refund
  appeal) writes
  only while its row is `PENDING` with `attempts` 0, so it never races a worker
  that has claimed the row; that worker reads the refusal and moves it itself.
  It reads the row's plan and writes compare-and-set on it, skipping a slice
  already moved, so two deliveries of one refusal move it, and alert, once.
- **The edit refund door** (`executeBookingModificationRefund`, #3984, #4992,
  `INV-PAY-146`) freezes its plan and writes its row inside the edit
  transaction (`reserveModificationRefundDebts`), under the locks each door
  already holds - global `pg_advisory_xact_lock(1)` and the lodge capacity key
  - so no new key or order. Since #4872 the freeze takes the Payment row
  (`lockPaymentForRefundedTotal`) and reads the superseded-capture hold-back
  there. R05 usually took that row already; where it posted nothing (no
  booking journal or charge yet) this is the edit's first take of it, the
  documented booking row -> Payment edge under `lock(1)`, which every edit
  door holds. No provider call runs inside it. A
  plan-less card-refund recovery derives its missing plan after provider
  preflight (`processBookingModificationRefundOperation`) under the Payment
  row alone, with no `lock(1)`; since ALP-1033 it reads the card plan's
  hold-back there and stops on a plan another run stored meanwhile. A manual
  hand-back reads the hold-back after its claim and after any credit
  give-back, so a member-ledger lock still comes before the Payment row.
  Since #4879 an edit review's card arm (`chooseEditReviewSettlementRoute`,
  through `planEditReviewCardRefund`)
  takes the booking owner's member-credit key and then the Payment row
  (`lockPaymentForRefundedTotal`) after its `lock(1)` and booking row, and reads
  the hold-back before it plans. The member key comes first because the
  completion's credit give-back and re-price take it after the claim; it is
  re-entrant, so they take it again at no cost. The still-owed preview
  (`previewEditReviewStillOwed`) has had no route since #4344 retired the
  officer review screens; its module stays only for the realdb tests' money
  cross-checks until wave C3 removes the completion machinery. It holds no
  `lock(1)`, takes neither and reads in its rolled-back snapshot. A
  "Paid another way" close reads it, and since ALP-1077 what every other open
  card refund owes (`readCardPlanHeldBack`), under the `lock(1)` and Payment row
  it already holds, after its claim. No new advisory key and no new lock order.
  After commit the edit sends that plan, closes the row on that plan once
  every slice is made, and otherwise leaves it owed: refusals moved, made
  slices marked, unanswered slices on their original key. The
  lockless `charge.refunded` recorder may update the ledger before recovery;
  the worker still sends the original slices and keys. Recording keeps the
  canonical Payment row lock; no advisory key, lock order, guarded transition
  or outbox participant changes (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`).
- **The ledger refund enqueue** inserts if absent (`createMany`,
  `skipDuplicates`) and refreshes only a `PENDING` row, so a repeat enqueue
  never re-plans a row a worker has picked up. A fresh plan with no refusal in
  it never replaces one a refusal moved, and is written compare-and-set on the
  plan it read (#4103).
- **A pre-persisted door's happy-path close** (`closePrePersistedRefundRow`,
  `pre-persisted-refund-close.ts`, #4144) is a compare-and-set on the plan the
  door sent. The cancellation, a booking edit's own-card refund (#4992), the
  edit financial review, the duplicate capture, the capacity race and an
  approved refund appeal (ALP-921) close a
  row that is open and still on that
  plan (`sentPlanRowWhere`). A row the runner holds on the same plan is
  closed: its replay of the same keys is answered with the door's refunds, and
  only the close that moved the row writes a record - the duplicate capture's
  event, and the capacity race's and the member cancel's REFUNDED event
  (`closeRefundRowRecordingEvent`, close and event in one transaction, the
  runner's close the same way; #4125, #4145, `INV-PAY-134`) - so it is written
  once. A row another
  writer re-planned is not on that plan and is left open: one moved after a
  refusal, or after Stripe's later report that a refund failed, is still owed;
  one re-planned only by the runner marking a slice made is left to the
  runner, whose replay closes it without moving money. Every pre-persisted
  door - an approved refund appeal, the cancellation, a booking edit's
  own-card refund and (ALP-1012) the edit financial review, the duplicate
  capture, the capacity race and the treasurer-approved late capture - settles
  through one step (`settlePrePersistedCardRefundRow`,
  `pre-persisted-refund-settle.ts`; #5877 review M1, ALP-1006): its close
  also marks each slice with the refund that made it (`madeRefundId`) in the
  same compare-and-set (`closePrePersistedRefundRow` `madeBy`; the cancel's
  and the capacity race's inside `closeRefundRowRecordingEvent`'s
  transaction, the late capture's only on an untouched row), and the runner's
  success on their rows marks every slice it made (`markResentSlices`,
  `isSettledPrePersistedDoorKey`, compare-and-set on the plan it sent; a mark
  the database refuses fails the attempt, and the replay sends the same keys).
  The seven doors are one list, `SETTLED_PRE_PERSISTED_DOORS`, typed over
  every pre-persisted door: the settle takes
  a door from it and builds the row's key with that door's own builder, so the
  door its close marks for and the prefix the runner marks by cannot disagree;
  `pre-persisted-door-close-census.test.ts` pins every other close of a
  pre-persisted row (`closeDoorRow`, `closePrePersistedRefundRow` and each
  `mark<Door>RecoverySucceeded`). While the runner holds a row (`PROCESSING`)
  only the door's own close can move its plan - the dashboard answer and a
  later failure's re-plan both leave a held row alone - and that close marks
  the same refunds and closes the row; the runner's mark and close then lose.
  The runner's mark is fenced on the plan, not the claim, so a stale attempt
  the reaper took the row from can also lose its mark to another plan-fenced
  writer. So the runner reads the row back (`settledDoorCloseWon`, a plain
  read outside any transaction) only after its own mark on these rows lost,
  with the plan that mark would have written. A lost mark is debug only when
  the row is `SUCCEEDED` with every slice marked by exactly those refunds
  (the door's close won); otherwise it warns, as a lost re-send mark did on
  main. The runner's close of an appeal's, an edit's or an edit review's row
  is debug only when its own mark lost and that same read-back passes: the door's close cannot
  have won if the runner's mark wrote. When its mark wrote, or there was
  nothing to mark, a lost close warns - as on main for the edit, and now also
  for the appeal, whose lost close main logged at debug whatever the row
  showed. The cancellation's replay close (`closeCancellationRefundAfterReplay`)
  and the duplicate capture's, the capacity race's and the late capture's
  replay closes (`lossExpected`) stay debug, as on main; each of those writes
  its epilogue (the duplicate capture's event, the capacity race's REFUNDED
  event, the late capture's record and Xero step) only on the close that
  moved the row, so once. A stalled attempt whose row the treasurer closed
  "Paid another way" still marks the unchanged plan and loses its close: on
  an appeal's or an edit's row that warns; on a cancellation's it is debug,
  as on main. Either way the double payment is listed by the paid-twice check
  (`card-refund-paid-twice.ts`), the backstop. A runner that marks first moves the plan, so
  the door's close then loses and is read back: the runner closes the row and
  records the cancel's REFUNDED event (`closeCancellationRefundAfterReplay`),
  with no actor. Both orders, on a cancellation's and an edit's row, are
  proven on PostgreSQL in `door-card-refund-attribution.realdb.test.ts`, and
  on the four ALP-1012 doors' rows in
  `door-card-refund-attribution-more.realdb.test.ts`; the
  read-back's branches, the "Paid another way" close that warns, and the
  appeal's row, in the mocked
  `refused-card-refund-retry.test.ts` and `payment-recovery.test.ts`. Two
  runners racing a mark (a stalled attempt reaped and the row claimed again)
  are reasoned, not raced on PostgreSQL: both send the same keys, so Stripe
  answers both with the same refunds and whichever mark lands writes the same
  ids, and only the attempt holding the current claim can close
  (`heldPaymentRecoveryClaimWhere`). A dashboard answer can still mark a slice of a door's
  row no worker holds, with a refund made outside the app, before the door's
  close: that close then loses (read back, and alerted on an untouched row),
  the runner sends nothing for the marked slice and closes the row, and the
  door's own refund is left unmarked - the owed reader fills the slice with
  the dashboard refund and matches the door's by amount
  (`attributeRecordedRefunds`), as on main. Unmarked, a closed
  row's refund is matched by amount to the newest open row with a same-sized
  slice raised before Stripe made it - an appeal's row written while the
  door's refund was in flight - so that row read as paid and the appeal
  ceiling freed its cash. Deploy window: an older
  runner still closes these rows unmarked; an older door's close on a plan a
  newer runner marked loses its compare-and-set and is read back. One guarded
  single-row write each; no new key or order. The window this shuts:
  the door's refund is made, the runner claims the row and its attempt fails,
  Stripe's later report that the refund failed re-plans it
  (`card-refund-failed-later.ts` writes only a tried row), and only then the
  door's close runs. The row's key is built once per door (`closeDoorRow`
  hands it to the close and to the read-back).
  The late-capture approval closes only a row still `PENDING` with `attempts`
  0 on the plan it sent (#4126, `untouchedPrePersistedRowWhere`, the
  compare-and-set it shares with the doors' refusal re-plan,
  `replanPrePersistedRow`), as its record is written by whichever close moves
  the row. Every door reads a lost close back (`reportLostPrePersistedClose`):
  closed, held or re-planned is logged and left to the runner; a row that is
  gone (nothing deletes one) is logged as an error; a row still `PENDING`
  with `attempts` 0 is an anomaly, logged and alerted to officers once for
  the row (`<door>-close-lost:<row id>`), naming the refund.
  A close that threw is logged and left to the runner's replay.
- **The worker's failure write** (`failPaymentRecoveryOperation`) is fenced on
  the attempt's `attempts` and a live claim, so an attempt the reaper gave up
  on cannot write `FAILED` over a reclaimed one. Not on the claim time: an
  attempt may re-stamp that itself (`holdAdditionalIntentRecoveryClaim`, the
  worker's own superseded hand-off). **Its close** (`completePaymentRecoveryOperation`,
  #4675) is fenced on the claim time as well, because every re-stamp is
  threaded to it: the hold returns the claim it re-stamped, and the hand-off
  reads back the claim its write took. The reaper's write takes both fences, each
  its own clause. Every claim therefore counts an attempt: the worker's claim,
  and the superseded hand-off a succeeded-intent door makes
  (`queueSupersededPaymentIntentRefundRecovery`: the webhook, and since #4300
  `confirm-payment` and the pay step's and `/pay` link's reconcile arms,
  `INV-PAY-138`), which takes the row from outside any attempt and so spends
  one of its five. That check takes no advisory lock; the settle reads the
  same superseded-machinery reading again under `lock(1)` and refuses the
  capture there (`superseded_capture`), so an edit landing between the two is
  caught, and the saved-card doors meet the same refusal.

The legacy group settlement replay and the superseded group intent's webhook
refund carry no plan: each reads Stripe's refunds on the intent before it asks
(`keyAfterStripeRefusals`), outside any transaction, and moves its key past the
refusals there.

The "Paid another way" close above claims only `PENDING|FAILED` rows with
their attempts spent, so it never meets the runner's re-plan; nor do
"Nothing left owed" and "Try the card again" (#4368), which claim the same.

**Deploy window.** An older release still draining knows no refusal: its
worker closes a refused row as paid, and drops a slice's key generation, so it
replays the slice's first key and reads Stripe's cached refusal. Nothing is
refunded twice within Stripe's 24-hour key window; a row it closed is found by
a recorded `failed` or `canceled` refund with no later one, and checked against
the Stripe dashboard.

## Charge-backed refund recovery preflight (#4359)

`checkCardRefundResend` (`INV-PAY-145`) adds no advisory key or enclosing
transaction. Every provider read finishes before its refund recording begins.
Recording reuses `recordStripeRefundsAgainstTransaction`: Payment row, refund
rows, transaction rows, then any failed-later recovery writes. This is the
existing narrow Payment-row contention domain (`INV-LOCK-001`); no tier is
composed or reordered (`INV-LOCK-002`) and no Tier-2 site is added
(`INV-LOCK-003`). The subsequent Xero outbox enqueues run after that commit.

A dashboard hold uses the runner's existing terminal failure writer,
`markPaymentRecoveryOperationFailed`, fenced by live status, the claimed attempt
and a non-null processing start. A lost hold claim sends no refund, alert or
audit. The hold keeps the row's amount and writes no plan; the only plan write
is the preflight's own slice-evidence mark below, made before any hold. All
involved unsent charges are checked before any slice is sent. No new status or
refunded-total writer is introduced; specialised combined-group executors are
unchanged.

Once recorded evidence requires a hold, the check stops immediately. A read or
recording failure on a later charge cannot replace that hold with normal retry
backoff; the conclusive charge's refund ids remain in the hold audit.

#4858: a superseded intent's refund with no stored plan, sized on its charge's
ledger after the preflight (#4699), holds the same way before it sends while
the owed figure credits it with a refund its own request did not make
(`holdSupersededRowSizedOnAnotherRefund`, the rule "Try the card again" reads,
`foreignRefundsSizingSupersededRow`, against the preflight's own Stripe
listing). It adds one plain read of the payment's card refund rows and
recorded refunds, outside any transaction, and no key, lock or site
(`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`). It reads AFTER the sizing read of the charge, so every
refund the size counted is checked. A refund recorded between the two reads is
checked without being counted and holds the row conservatively. One that fails
between them was counted but is not checked: the row asks for less and is not
held. That is the case of a refund failing before the runner holds on it.
The held row's bank close is then refused while the failed-later row has not
gone back to the card (#4492); this hold adds no key (both pinned in
`payment-recovery.test.ts`, "#4858"). A refund recorded after both reads neither sizes the send nor
holds it: as #4699 states, Stripe refuses a request beyond what the charge
still holds, and the next attempt reads that refund.
Proven on real Postgres by `superseded-refund-another-door-hold.realdb.test.ts`:
the other door's ledger write holds the Payment row while the runner's
preflight queues behind it; the runner then holds, sends nothing, and that
refund failing later is owed once, on a row of its own. Counterparts
reconciled: the ten latest merged PRs on this runner and preflight, #4849,
#4820, #4791, #4749, #4727, #4714, #4698, #4700, #4694 and #4689; none takes a
lock this read could invert.

The read cannot exclude a Stripe dashboard action made after it returns. Stripe
has no lock shared with the database, so holding a database transaction during
the call would not close that race. Mixed old/new workers retain the old
worker's behaviour; this protection applies only to attempts on the new code.

A dashboard refund's exact answer (INV-PAY-176) is written in its own
transaction after that provider read, under `lockPaymentForRefundedTotal`
only (`PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`). It never marks a PROCESSING
row, whoever reads the listing: that runner's claim already read its plan, so
the refund stays a question and the row holds. Any other row is marked with a
compare-and-set on status, attempts and the plan read, so a claim taken in
between makes the write lose and nothing is written. Under the same Payment row
it reads the refunds marked on every card refund row of the payment, closed ones
too (`refundsMarkedOnPayment`, #5535): a marked refund paid that row's debt, so
with no answer or question of its own it is left alone. "Nothing left owed"
marks under the same row, so whichever commits second sees the first. Before
sending, the preflight also holds on any live answer for the row whose mark is not on the
plan it is about to send. No new advisory key and no `lock(1)` on that path.
An officer's answer and its undo (`answerDashboardRefund`,
`undoDashboardRefundAnswer`) change what a dead row owes, so they take
`lock(1)` first and then the Payment row, as `lockDeadCardRefundRow` does: a
Paid another way close of the same debt waits, and one refund cannot pay two
debts. The answer that names a debt makes the same read of the marks there, and
is refused (409) for a refund another row is marked with, or for a debt that
still owes where closed ones counted every cent of it (ALP-1203,
`paidClosedDebts`, from what `planAnswer` has already read); "paid none of them"
stays open to the officer.

The answer also settles every card refund held on that refund, in the same
transaction (ALP-1203, `INV-PAY-190`). Stripe's refunds on the payment's charges
are listed before it opens (`listPaymentRefunds`). Under `lock(1)` and the
Payment row, `planAnswer` reads the payment's rows, refunds and answers once and
decides each row: sent whole, closed, cut so the rest is sent, or still held.
`settleAnsweredRows` then writes each by one compare-and-set on status, attempts
and the plan read (a new hold's words are guarded on the words read). A row sent
goes through `rearmDeadCardRefundRow`, the claim "Try the card again" makes, which
reads the time it is due under the locks. A row whose rest is sent takes two writes:
the cut, then that claim on the cut plan. One
lost write rolls the whole answer back, so no row is settled by an answer that was
not recorded. The runner is started after the commit (`sendAnsweredRows`), and
makes every check it makes for any row. No new advisory key, tier or order
(`INV-LOCK-001`, `INV-LOCK-002`); the site is the answer's, already registered
(`INV-LOCK-003`). Its counterparts:

- **The runner.** A row being sent (`PROCESSING`) refuses the answer. A runner that
  claims a row between the read and the write makes the compare-and-set lose, and
  the officer gets a 409.
- **A runner that stalled** may still send the whole amount after its claim went
  stale. The rest of a cut slice is a different amount under a different key, which
  Stripe would not answer with the first refund. So the rest is due no sooner than
  30 minutes after the runner last had the row (`answeredRowDueAt`), which is the
  time a claim takes to go stale. An answer's write keeps the row's own time, so it
  does not restart that wait; an Undo's does. The preflight then stops the row if the whole
  went after all (`earlierKeyRefundsToHold`). Limit: a whole refund that Stripe
  lists only after the rest was sent is told to officers, not prevented; one listed after a
  hand-made refund of the exact amount closed the row is counted, with no such alert.
- **Two officers, or two answers:** the second waits on `lock(1)`. Two about one
  refund: the second gets a 409. About two refunds holding one row: the second reads
  the first's cents and settles the row, so the rest is sent once.
- **"Paid another way", "Nothing left owed", "Try the card again"** claim the row on
  the same guard, so one of them and the answer wins. The locked bank close and
  the list both refuse an answered repayment still waiting for its mark, and a row
  that what is left of another row's repayment may still fall on, while a question
  is open or an answer given again would pay it there (`paidAnotherWayRefusal` with
  `readSpareOnDebt`, read under those locks). Where neither can be done, the close is
  refused only if the figure the list warned of has moved. A bank
  close that won first keeps its share: the answer names the original debt even
  when the journal posts from marks on other rows. A balance carried by that
  close or by Undo is marked or closed under the same guard, never re-armed.
- **A refund failing later** queues on the Payment row. It finds the mark the answer
  left and owes that amount again, or commits first and the answer reads it as not
  counted. Where an officer named another refund for the same closed row, it first
  moves the marks to that one (`handMarksToOthersNamed`), by the answer's own
  compare-and-set on status, attempts and plan. Before it raises a row, it moves
  what is left of them to any refund an officer named a debt for that has cents
  to spare (`handMarksToSpare`), by the same write, and never on a row being sent
  (`PROCESSING`). It does so for a refund the app had matched by itself too. If either write loses, the whole
  delivery rolls back and Stripe's retry decides it again. The journal is posted
  again after those moves, in the same transaction.
- **The Undo** puts every slice the answer cut back whole. It is refused once the rest
  was sent or asked for (`restNotUndoable`), which it reads under the locks from the
  row and, where an earlier try may have asked, from a list Stripe gave before them. A
  row written since that list was read refuses the Undo (409): a whole try may have
  run in between, and the list would not show what it sent. A
  row the answer released goes back on hold wherever the app would still send it by
  itself, queued or waiting to retry. It is found by the audit entry that released it
  (`releasedByAnswerAbout`), and held on a guard of the status and attempts read, so a
  runner that claims it first makes the Undo lose, even if its try has ended. The rest
  of a cut refund goes back on hold only while it was never tried; after a try the
  Undo is refused until the tries have stopped and Stripe shows no refund for it.

`card-refund-part-repaid.realdb.test.ts` overlaps an answer with a second one and
with the runner on real PostgreSQL.

The undo also works once the debt's row is closed (#5535, owner decision of
24 Dec 2026). Under the same `lock(1)` and Payment row it reads the payment
again (`closedMatchUndo`), clears the closed row's mark with a compare-and-set on
status, attempts and plan (`writeAnsweredPlan`), and raises the debt on a new
row under a unique key made from the undone answer
(`createStillOwedCardRefundRow`), then stamps the answer undone, guarded on
`undoneAt` null. It also reads, under those locks, the open late-capture
reservations no recovery row says (`readUnrowedReservedCentsByPayment`): they take
part of what the payment holds. A late capture's refund is reserved under the
Payment row, so it is read before the undo or waits for it. Limit: one the journal
does not reserve (it is inactive, or the booking is outside it or has no receipt;
`lateCaptureSliceFitsFreeCash`) is seen by nothing while it is in flight, so an undo
then can raise a debt the payment no longer holds once that refund is recorded, and
the new row reads $0.00. An open row's undo, and "paid none of them", judge
under the same locks whether a row would leave the officers' list
(`openMatchUndoRefusal`, `paysNoneRefusal`), by the list's own condition
(`deadCardRefundToSettle`). A refund recorded
while another stood on the row, for the debt an earlier undo had moved there, is
read the same way (`matchedDebtAlsoPaidBy`): it refuses the undo of a closed row
and takes the undone one's place on an open one.
A lost guard rolls all of it back. No new key, tier or order
(`INV-LOCK-001`, `INV-LOCK-002`); the site is the undo's, already registered
(`INV-LOCK-003`). Its counterparts:

- **Two officers:** the second waits on `lock(1)`, finds no live answer, and gets
  a 409. The unique key is the backstop. An undo names the answer its screen
  showed, so a later answer about the same refund is refused, never undone from
  an old screen.
- **The runner** holds no Payment row while it sends. A row it has claimed
  (`PROCESSING`) refuses the undo. A runner that closes the row between the
  undo's read and its write makes the compare-and-set lose, so the officer gets a
  409 and tries again on the closed row. The new row has its attempts spent, so
  no runner ever claims it.
- **The automatic match and a failed-later write** queue on the Payment row.
  Stripe failing the refund first undoes the answer itself, so the undo finds
  nothing; the undo first leaves a refund that marks no debt, so its failure
  raises none. One debt either way. The match reads its listing before it holds
  the Payment row, so it also reads the refund's stored status under that row: a
  listing older than the failure matches nothing.
- **The refund recorder** takes the Payment row alone. A refund the closed row
  sent, its reply lost, may be recorded after the undo: `markOwnRefundsOnMovedDebts`
  then marks the row the debt moved to, open or paid another way, by the same
  compare-and-set. A lost one
  marks nothing and the next delivery tries again. A row being sent is left alone.
  So is a refund another debt was settled on by its amount (`settledElsewhere`): a
  row closed on it, or, once a bank transfer closed the row the debt moved to, any
  row that counts it. If it fails, the debt closed on it is owed again on a row of
  its own; an open row that had counted it owes that again by itself, and the
  officers are told (`openRowsOwingMore`).
- **Paid another way, Nothing left owed and Try the card again** queue on
  `lock(1)`, so each reads the debt before the undo or after it.
- **A member merge** takes neither lock. It moves the answer's
  `answeredByMemberId`, so the two meet only on that row and the members' own;
  the journal finds the debtor along the committed merge.

In `card-refund-dashboard-answer-journal.realdb.test.ts` the two officers, the
runner, a refund failing later, and a re-match of the new row beside Paid another
way are overlapped; the merge is run first and the undo after it.

After an undo of a closed row commits, and with no lock held, the undo reads the
charge's refunds from Stripe once and gives them to the automatic writer above,
in that writer's own transaction (`askWhichOtherRefundPaid`). A dashboard refund
made after the old row closed is then asked about on the new row. Only refunds
the app has recorded and Stripe lists as made are handed over, and beside one that
is left out no other of its amount is matched by itself (`askOnlyCents`). A refund Stripe
has failed is left to the failed-later writer, which reads its answer to find the
debt it paid. If the automatic writer fails, such as by losing its compare-and-set
to the runner, it runs once more; a second failure is logged and changes nothing.

The automatic writer stores the officers' alert as owed
(`oweDashboardRefundMatchedAlerts`, `INV-INT-042`) in its own transaction, by
one insert on a key made from the answer it has just written, so no other writer
can hold that key. The email is sent after the commit, with no lock held: by the
refund webhook once its Xero note is queued, by the undo for a match its one read
makes on another debt, and for a match the runner makes just before it sends, by
the payments cron's sweep, so neither waits on a mail provider.

All three, an answer of "pays none" included, then have the member-money
journal follow the answer (`followDashboardAnswersInJournal`, #5535) in the same
transaction, through the one card-refund cash writer. It locks the same Payment
row again and nothing else: no new advisory key, tier or order. The journal
context is resolved before the transaction opens (`INV-LOCK-004`). Each answer,
with its slice's reservation, and each reversal of one sits in a savepoint: what
the journal's rules refuse takes back only what that step posted, and any other
fault rolls back the caller's transaction. Every
other caller of the cash writer holds the same Payment row, so an answer, its
Undo and a refund recorded together post in turn, and each reads the live answer
under that row. The sender's reservation takes it too, so a slice is either
reserved before the answer or refused after it. Two settles, an Undo against a
recorder, an officer's answer against a recorder, and a sender's reservation
against the automatic answer are forced in both orders in
`card-refund-dashboard-answer-journal.realdb.test.ts`. A slice reserved before
the answer may still be sent, because no lock here reaches Stripe: the refund
census lists that second refund when the booking is in the journal, and nothing
lists it when the booking is not.

Slice evidence (#4510, `INV-PAY-147`) adds one writer and no key. Once a
charge's provider read and ledger write have finished, the preflight opens one
short transaction, takes the Payment row (`lockPaymentForRefundedTotal`, #5535),
reads the payment's refunds and card refund rows, and marks the slices whose
`refundSliceKey` it found in one compare-and-set of `allocationPlan`, guarded on
the stored plan as read (a later charge's on the plan just written) and the
runner's claim (`heldPaymentRecoveryClaimWhere`: `PROCESSING`, `attempts` and
`processingStartedAt`). The order is the Payment
row, then the recovery row, as in the failed-later writer below; no advisory key
is taken and no provider call runs inside. A lost write sends nothing and
overwrites no mark. When every refund the app made on the charge is on this plan
already, it neither reads nor locks. With or without a mark, the claim is read
once more, by the same predicate and outside any transaction, before the plan is
handed over to send (`requireClaimStillHeld`, #5535): a run that stalled
past the stale reaper while an officer closed its row as "Paid another way" sends
nothing. Limit: a claim lost between that read and a request to Stripe is not
seen. The read covers the whole plan, so with several slices only the first send
follows it closely. Across mixed
workers, a key an old worker sent without evidence is refused by Stripe for 24
hours when sent with it (`idempotency_error`). `refundPaymentTransactions` then
sends that key once more with the old body, which Stripe answers with the
original refund; a second refusal moves no money. Limit: past the key's 24-hour
expiry, a legacy refund that was never recorded carries no evidence to adopt,
and its slice can be refunded again.

That transaction also decides whether the row is HELD (#5535,
`card-refund-earlier-key-refund.ts`). A refund the app made under an EARLIER key
of the debt, before the debt moved to its present key (`earlierKeyRefundsToHold`),
or of the row an Undo or a part close took the debt off
(`readCardRefundCarriedFrom`, a plain read under the same Payment row),
is never taken to pay the slice. It counted as money sent back from the moment it
was recorded, and many writers size or close money on that total: a cancellation,
a price change, a refund request, a credit, a bank hand-back, another row's
close. None of them records which refund it counted, so no check could prove the
refund unspent, and one that listed today's writers would silently miss the next.
Every such refund holds the row for an officer. A refund under the row's PRESENT
key holds it too when another row has already used it (`refundSpentOnAnotherRow`):
one marked with it, one whose bank close names it (`countedAtClose`), or one
closed on it by a release that wrote no mark.

The Payment row is what makes that second check safe. "Nothing left owed" marks
the refund it closes on, and holds the same row from before its read until its
commit, so whichever of the two commits second reads the first: the preflight
finds the mark and holds, or the close finds the refund already used and answers
409. Both orders are forced on real PostgreSQL in
`card-refund-earlier-key.realdb.test.ts`, with two rows of one debt re-sent
together (both hold) and a refund that fails between the ledger write and the
mark (no mark, nothing sent). A door or the runner that marks or closes a row
without this lock does so with refunds Stripe made under that row's own key, so
it uses no other row's. `charge.refunded` marks a dead row without it too, and
pairs by the row's metadata, charge, cents and window under the #4312 rules.
Limits: a refund Stripe makes after the listing was read is not seen. A slice
another refund has already paid is not checked, because nothing is sent for it.
And a refund whose metadata names the booking but no `reason`, which no door of
the app makes (a script calling Stripe could), reads as made outside the app.
If it fails later and nothing recorded which debt it paid, the row raised for it
does not know the row before it, so an earlier refund by that row is not found.

**A payment's debts taken together** (ALP-1129, `INV-PAY-186`). Each reading
above is about one row, so a payment with one debt paid twice could still send
another debt its refunds had covered. After every provider read, and just before
the claim is read again, `holdRowCoveredByRefundsOfOtherDebts` opens one more
short transaction, takes the Payment row alone (`lockPaymentForRefundedTotal`)
and reads the payment's refunds, card refund rows, live answers, "Paid another
way" closes and latest cancellation. `refundsBeyondDebtsOn` decides from them.
Where it holds the row, the same transaction writes the hold: one guarded terminal
failure with its reason, through the one route to `FAILED` (`holdRowUnderPaymentLock`,
`INV-PAY-056`), on this run's claim (status, attempt and processing start). The
refund is then seen as used by the next reading, which waited for the lock, and does
not hold a second row. A lost claim rolls back and holds nothing. No row is ever
half held, so the stale sweep has nothing to finish. The officers' email and the
audit entry follow the commit. It takes no advisory key (`INV-LOCK-001`), only the
order the mark above uses, Payment row then recovery row (`INV-LOCK-002`), and adds
no Tier-2 site (`INV-LOCK-003`).

A refund can have paid a debt twice on any of the payment's charges, so the
preflight first lists and records the captured charges the plan does not refund,
each as above and outside every transaction: one extra Stripe request a charge.
A read that fails sends nothing and retries, naming that charge
(`OtherCardChargeUnreadError`); where Stripe says it has no such charge, no retry
can help, so the row stops at once for an officer. When the row's own charges show
every slice made, it neither lists the others nor takes this reading. When Stripe
lists no refund that counts, it takes no reading either.

These writers hold the Payment row: the refund recorder and the failed-later
writer inside it, an automatic or an officer's dashboard answer and its Undo,
"Paid another way", "Nothing left owed" and a cancellation. Each has committed
and is read, or waits. Two kinds do not take it. The first writes only the row it
has claimed or raised, on a status guard, and raises no debt: the runner's claim
(which clears `lastError`), its close, its failure write (but for this hold, which
is written under the Payment row), the stale sweep, the plan writers that move a
refused slice to a fresh key or record a re-send, and a door closing, re-planning or
noting an error on the row it raised itself. The second is the hand-off of a superseded payment that was taken after all
(`handoffSucceededSupersededIntentToRefund`), which raises its refund row after
its own transaction: a debt raised just after the reading takes nothing from the
answer already given, and asks for itself when it runs.

Two rows of one payment read in turn. A row already held on a refund keeps it,
from the moment the hold commits. Otherwise the first row to ask is held,
whole. The refund is never left for another waiting row: a door may send that row,
or the app may give up on it, without this reading. The one exception is a refund
the owed figure already places on another open row that nobody can be sending: it
is that row's. This hold therefore puts no cent of a refund on two rows, whichever
runs first or if both run at once; one larger than the first row's debt can hold
the next on what is left. The hold for the app's own refund (`INV-PAY-147`, #5535)
is another rule, about one row, so the two can name the same refund.

When any refund on the payment fails, a row this rule already holds that still shows
an amount owed is told of it (`tellOfHeldRows`, below): one fewer refund counts, so
its words may no longer be true. It is not queued again. One that shows nothing owed
keeps its words: the row the failure raises is what is owed.

"Paid another way" keeps the refunds a held row names (`closedAfterHold`). It
reads the row before it holds the Payment row, and a failure recorded in between
can rewrite a held row's words, so its claim (`deadRowClaimWhere`) is also held
to the `lastError` it read: a row whose words have changed is refused, and the
officer reads it again.

Forced on real PostgreSQL in `card-refund-debts-covered.realdb.test.ts`: each
writer waiting for the reading, both row orders, a second worker reading while
the first holds its row, a refund failing in that moment, which waits and then tells
the held row, a claim taken by another run, which holds nothing, and the gap below, where the recorder, a later failure, an Undo of another debt's match,
another debt's "Paid another way" and a cancellation each commit, and "Paid
another way" of the row being sent is refused.

Limits. What commits between this reading and Stripe's reply is not seen,
including a refund by another worker already past its own reading: the next
debt's reading sees it. A refund that the action raising it sends at once, before
any recovery (the direct callers of `refundPaymentTransactions`), never takes
this reading. Nor does a group's organiser-card refund: see below. A refund
counts for a debt only on the debt's own charge and for its exact amount. Any
other is read as goodwill and covers nothing, so a later debt is still sent
(ALP-1203). The other way about, one goodwill refund that does fit an earlier debt
stays left over once an officer has paid the row it held by bank, so it holds
every later debt in turn. A door can still be sending a row it raised when the
runner claims and holds it, and its close takes no Payment row: the row is then
paid by its own request, the refund it was held on is spare again, and another
debt sent meanwhile on the strength of that hold has gone (ALP-1196). A
process that stops after the hold commits and before the email, or loses the
commit's reply, leaves the row on Stuck States with nobody emailed and no audit
entry, as after any terminal failure. A refund that fails between that commit and the email has the
failure's email sent first, and the hold's older words after it; the row keeps the
right ones. Where this reading's own transaction fails on the last attempt, the row
is dead and names no refund, as for any read here that fails. Last, on a row of
several slices where the bank paid only some of them, a refund recorded before the
close and marked on the row after it can be missed, or put the row's other marked
refunds in doubt with it.

Counterparts reconciled for ALP-1129: #6088, #6049, #6047, #6045, #6027, #5949,
#5918, #5906, #5887 and #5799, and by file also #6022, #5981 and #5939. None of
their locks, orders or guarded writes changes. The organiser-child and
whole-group executors dispatch before the preflight, and the reading covers one
booking's payment.

Counterparts reconciled for #5535: #6027, #5981, #5949, #5939, #5918, #5906,
#5887, #5799, #5793 and #5627. The runner's claim, the failed-later writer, the
dashboard answer and its Undo, and the sender's reservation keep their locks and
their order. So do "Nothing left owed" (`closeCardRefundNothingLeftOwed`), which
now also writes the mark inside its claim, "Paid another way" and the developer
repair (`repairDeadCardRefund`): each closes a row under the Payment row the
preflight's mark takes.

Counterparts reconciled for #4510: open #4472 and the ten latest merged
refund PRs #4495, #4490, #4437, #4424, #4419, #4327, #4341, #4307, #4228 and
#4235. Their Payment-row, global-before-Payment, refund-note and guarded-close
contracts remain intact. The preflight shares the existing webhook note router
rather than creating a competing note rule.

## A card refund that failed later: the Payment row lock, and a try of lock(1) (#4104)

A refund Stripe accepted (`pending`) and failed later (`INV-PAY-128`) is kept
owed inside the one writer of a charge's refund rows,
`recordStripeRefundsAgainstTransaction`, in the transaction that sees it fail.
That writer already takes the refunded-total order - the Payment row
(`lockPaymentForRefundedTotal`), then refund rows, then the transaction row -
and the debt's writes come last, on `PaymentRecoveryOperation`:

- **Exactly one writer sees the failure**: the guarded counted -> refused write
  (`recordStripeRefundLedgerEntry`), or a door told `pending` by a replayed key
  while the row already says refused. Two deliveries of one event queue on the
  Payment row; the second sees the row refused and writes nothing.
- **One row owes it.** The owner search reads every card refund row of the
  payment under that lock: a row of its own, or a slice that already records
  the failure (`failedRefundIds`), means another observer decided - nothing is
  written. Otherwise the open row that counted it (marked `madeRefundId`, or
  the unmarked slice the owed figure fills with it as the payment stood before
  the failure, when the refund carries exactly that row's runner metadata) is
  re-planned, and with none a row is inserted keyed on the Stripe refund
  (`card_refund_failed_later_<refund>`, `skipDuplicates`). A refund that names
  no booking writes an audit row on the same transaction instead.
- **A re-plan** is a compare-and-set on the plan, status, `attempts` and
  `nextRetryAt` it read (a claim or re-arm between moves one), never on a row
  someone may be writing: a worker mid-attempt (`PROCESSING`), or a row no
  worker has claimed yet (`PENDING`, no attempt - a door's inline attempt may
  still close or re-plan it). There, or when the plan moved since the read, a
  failure seen by its own counted -> refused write throws
  (`FailedLaterRefundHeldError`): the whole transaction - refund row and
  refunded total too - rolls back, and the webhook answers 500 or the cron
  reads it back again next run. A failure a door or worker meets replaying its
  own key is handed back to it as refused, and it moves its own row
  (`INV-PAY-128`'s refusal path). The same holds for the row that may have SENT
  the refund, whichever row the amounts counted it on (`rowSendingRefund`,
  `INV-PAY-185`): while that row is mid-attempt or untouched nothing is decided,
  so it cannot close on a refund that has failed. That includes the row's own
  run, when it is the first to read the failure in Stripe's list: its door, or a
  run that took its claim over, may be about to close it. The run fails and sends
  nothing, and the next report is recorded between its runs: Stripe's, or the
  read-back's, which asks only about refunds not yet recorded as succeeded. If its
  tries are spent first, the row waits on Stuck States. Until that report comes the
  row reads as owing nothing there, and its message names the failed refund: the
  officer acts on the message. Between its runs, the open
  row that alone can have sent the refund is the one re-planned
  (`openSliceMadeFor`), so a door still finishing cannot close it on that refund.
  Where another refund had answered that debt and still pays it, and no other
  open row had counted the failed one, nothing is owed on it and only the audit log
  says so. An open row that had counted
  the failed refund owes that again by itself, and the officers are told of it as
  well (`owed-where-counted`). Of two equal debts the amounts cannot say which one the
  refund still standing paid, so both rows are named, and an officer waits for the app to
  finish with the other before paying one. Where the app has stopped trying each of
  them, no run can move that refund, and only the row left owing is named. A refund from before slices carried their key does not say
  which of two equal debts sent it: while either row is untouched the report is
  refused, for as long as that takes. After several failures on one booking, two held
  rows can each read the same missing amount as owed, so each says to add up what the
  member has had back before paying. One refusal rolls back everything its delivery
  reported, the other refunds and their totals too, and the next one records them
  together.
  Where an Undo raised the row, the same write
  marks it with the app's own refund that had paid the debt before it moved
  (`planOnceMarkReleased`, which the Undo of an open match shares), read under
  the Payment row (#5535). Only a refund the recorder noted on that row as ours
  (`ownRefundIds`) counts here. A noted refund comes before a match by amount: an
  open debt of the same amount that had counted it is owed instead, and the
  officers are alerted; with none, nothing is owed and nobody is. One that a row
  had counted when it closed is spent there. The notes go with the mark they
  stood beside, except that another still standing stays beside the new mark.
- **A door that marks a slice made after the failure was handed to a row of
  its own** (the event between the door's record and its plan write) leaves a
  marked slice whose refund is refused: the owed figure reads it filled by the
  failed-later row, and the runner never sends a marked slice, so it is owed once.
- **A "Paid another way" close on a row that may have made the refund**
  (#4210, `INV-PAY-142`) is read on the writer's client after that lock,
  before the new row is inserted: a completed close record keyed on any such
  row (`cardRefundPaidAnotherWayClosesWhere`). The close takes `lock(1)`, then
  the same Payment row, and writes its record and its claim there, so the two
  serialise on the row: a close that committed first is seen and the new row
  is raised held (attempts spent, never claimed). Where the open row that
  counted the refund exists, a failure that committed first re-planned it, and
  the close against the figure it read is refused (409). Where the dead row
  that sent the refund does not count it, a failure first raises a live row
  and the runner sends it; that row's bank close is then refused (#4492). A
  close that commits first is still seen, and the new row is raised held. A
  read only - no new key, no new order. The read also covers the rows raised for
  an earlier failure of the same debts (`rowsRaisedFor`, by `madeByOperationId`,
  #5535), from the rows already read under the lock. Where an Undo or a part
  close moved the debt since is read there too (`cardRefundCarriedTo`), and a
  close on that row counts as well. The app's own refund and the
  dashboard refund that answered it can both fail, and an officer may have paid
  the first failure's row by bank.
- **A debt refunded twice is decided in that same step** (`INV-PAY-185`): whether
  another refund still pays the debt, or a row already owes it
  (`failedRefundDebtStillPaid`), from the rows, refunds and answers already read
  under the lock. Whether the booking's money was worked out while both refunds
  counted (`moneySizedSince`) is read after that, on the writer's client: the
  booking's status and `CANCELLED` events, whether a group cancellation is still to
  cancel it (`groupCancelInProgress`), its edits, credits and hand-back tasks
  written to since, and the payment's card refund rows and refunds. A single booking's
  cancellation, an approved refund request and an edit's review take the Payment
  row before they read what the payment has given back, so each either committed
  first and is seen, or waits and then reads the refund as failed. An edit
  (`refundableCashForModification`) reads that under `lock(1)`, before the Payment
  row or without ever taking it. So this asks for `lock(1)` first, without waiting
  (`tryAcquireGlobalLock`), and only where it would otherwise call the debt paid.
  Not obtained, one may be part way through: the refund is held for an
  officer. Obtained, none holds it, and the next one waits for this commit and
  reads the refund as failed. That key does not show a group's cancellation
  (`group-cancel.ts`), which is not one transaction: it marks the group cancelled
  under `lock(1)`, reads its bookings and their payments with no lock, before the
  transactions that size and cancel them. So from that mark until this booking is
  cancelled the refund is held too, with or without a stored plan: a cancellation
  that gives nothing back stores none. A group settled by bank transfer cannot
  matter here today: a booking its organiser paid for that way has no card charge
  of its own. The cost is that any
  other holder of `lock(1)` at that moment, on any booking, holds this refund too.
  One delivery that reports several
  refunds failed decides them in one transaction, each knowing the others failed.
  Two deliveries queue on the Payment row, and the second reads the
  row the first raised, so in either order one debt has at most one row that is
  sent.
- **A row already held for a person is told that the refund it was held for has
  failed too** (`tellOfHeldRows`, `INV-PAY-185`), last of the decisions and under
  the same locks. It writes `lastError` alone, by compare-and-set on the row's
  status, attempts, next retry, plan and `lastError`; a lost write rolls the
  recording back, as above. Where the failure moves that row's own slice, the slice's
  compare-and-set comes first in the same transaction, on the same columns, and
  leaves `lastError` to this one. Where the whole delivery leaves another refund
  paying that slice, so that nothing is owed on the row, this one still says there
  that the refund failed and names the refund that pays it, where one is matched
  to it, by the same compare-and-set. A held equal debt that owes more than before the
  delivery, because the refunds left now pay others, is written too: the payment is
  read once before the first decision and once after the last, under the same
  Payment row lock. A row held on the payment's debts taken together
  (`INV-PAY-186`) that still shows an amount owed is written whichever refund on the
  payment failed. It never
  re-arms the row, because an officer may
  have paid by bank before recording it. A row a worker holds is left alone: if its run
  read Stripe before the failure, it finds the refund refused in the ledger and
  sends, or holds the row and tells the officers to check a refund that by then
  shows failed. A hold on the payment's debts taken together is decided and written
  under this lock, so it sees the failure or is told of it.
- **The same transaction ends by settling "none needed" credit notes** (#6010,
  `settleNoneNeededAfterFailure`): the voided notes' `XeroObjectLink` rows, last
  and `NOWAIT`. A busy one rolls the recording back, as above
  ([An officer's answer](#an-officers-answer-about-a-voided-card-refund-note-6010)).
  One transaction that takes all three takes the Payment row, then
  `PaymentRecoveryOperation` rows, then these link rows in id order. The officer's
  answer about a note takes the Payment row, then the links, and only reads
  recovery rows; an Undo or a match (#5535) takes no link row.

**The cancel card refund shortfall's completion** (`cardShortfallSettlement`,
#4097) reads these rows under the same Payment row lock beside the cancel's
own: a failed-later row still unsettled refuses the completion (409), as the
cancel's own row would.

It waits for no advisory key. `lock(1)` comes before the Payment row in the order,
so it is only tried (#5535, `INV-LOCK-002`). That is safe on two conditions, and
this writer meets both. The try never waits. And once it succeeds this transaction
holds `lock(1)` and can still wait, so everything it waits for from then on
(`PaymentRecoveryOperation` rows, and the `CardRefundDashboardAnswer` rows of the next
refund that the same delivery reports failed; the voided notes' links are `NOWAIT`)
comes after both in the order: nobody holding one of those rows waits for `lock(1)`
or for the Payment row. That includes a member merge, which moves
`answeredByMemberId` with no `lock(1)` and takes Payment rows `NOWAIT`. It moves no booking status or
capacity, and every other writer
of that row takes the Payment row before it - "Paid another way" (`lock(1)`,
then the Payment row, then its claim) - or touches only the row (the runner's
claim and re-plan), so Payment row -> operation row is no cycle. A reader that
sizes a refund net of promised card refunds (the edit review's cap,
`unfinishedCardRefundDebts`) reads the payment's refundable total before the
debts, so straddling this commit errs towards refusing.

**Refund appeal caps read under the Payment row (#4124).** A refund appeal's
ceiling nets the payment's open card refund debts (`INV-PAY-118`,
`refundAppealHandedBackParts`) beside its open hand-backs and late-cash credit,
then reads the payment. Two readers hold the money decision and take the
Payment row (`lockPaymentForRefundedTotal`) after `lock(1)` and BEFORE those
reads: the approval (`PUT /api/admin/refund-requests/[id]#1`) and the reopen
of a dismissed appeal task or (ALP-907) a cancellation's own hand-back
(`reopenInTransaction#1`), both through one reader,
`refundAppealApprovalCeiling` (#4872's hold-back included). Its card part
counts an approved appeal's refund from the approval's commit, before Stripe
answers, because the approval writes the refund's recovery row in its claim
(ALP-921; proven by `appeal-card-refund-in-flight-cap.realdb.test.ts`).
The approval's card plan leaves alone, per charge, what open card refund rows
still owe, a plan-less row where the runner will derive it (ALP-1024,
`readCardPlanHeldBack`, which refuses without `lock(1)`), read after the cap under
the same locks: a writer that skips the Payment row (a door's or the runner's mark and
close, after its refund is recorded under that row; a refusal's re-key) moves
no owed cents from one charge to another.
Since ALP-1033 (`INV-PAY-150`) the other card plans read the same hold-back
under the locks each already holds, with no new key and no new order: the
cancellation's claim, a booking edit's freeze and the edit review's card arm
through `readCardPlanHeldBack`, under `lock(1)` then the Payment row. The
runner's first plan for a row saved without one
(`readPlanlessRowCardPlanHeldBack`) reads it under the Payment row alone, where
it read the superseded hold-back before: the Payment row is what these doors,
the refund appeal and the runner each take before they read the open rows and
write a plan, so each reads the other's committed plan. The runner re-reads its
own row there and stops if another run has stored its plan. A cancellation's
shortfall part, marked paid back, reads the same hold-back before its
allocation (`resolveManualRefundTask`, `INV-PAY-129`), under the `lock(1)` and
Payment row a cancellation hand-back's completion already takes, so it never
takes the cash an open row owes; since ALP-1061 every hand-back completed under
`lock(1)` reads it too. The cancel preview
and the edit review's read-only preview take no lock and are advice. ALP-1047
adds three readers under the same `lock(1)` then Payment row: the capacity
race's plan (`settleBookingPaymentInTransaction`, on its own capture alone),
the payment of its part to check (`resolveManualRefundTask`, as a cancellation's
part) and the late capture's approval (`planLateCaptureApprovalRefund`, before
the task's claim). The duplicate capture alone still writes its plan under the
Payment row without reading the open rows (an owner decision, `INV-PAY-150`).
`lock(1)`, then the Payment row, is the order every holder of both already
takes (`INV-LOCK-002`; the paid cancel, "Paid another way", the organiser
child refund recorder), and no holder of the Payment row takes `lock(1)` after
it, so it closes no cycle. Under both, nothing that writes those figures can
commit between the reads: this writer and every other refunded-total writer
hold the Payment row.

**Edit hand-back caps read under the Payment row too (ALP-1004).** The reopen
of a dismissed edit hand-back (on a live booking; cancelled, the appeal's
ceiling, ALP-1062) and an edit review refunded by hand cap at
`editHandBackCashCeiling` (`INV-PAY-117`): the refundable cash less the open
non-cancellation hand-backs and the same owed card part the appeal reads
(`openCardRefundOwedCents`, one fresh read shared with
`refundAppealHandedBackParts`), without the appeal's late-cash credit or
hold-back. Both take the Payment row after `lock(1)` and before that read: the
reopen after its booking row with every journal edit hand-back
(`isDisputeLossHandBack` covers them all, "raised in error" ones too), and again
inside `reopenCashCeiling` (`reopenInTransaction#1`), the review
(`resolveManualRefundTask#1`) after its booking row and the owner's credit key
and before its pre-claim check, as its card plan already does, then the
status-guarded claim; the allocation re-takes the row it holds. Its
counterparts: the approval and the recovery runner write a card refund's row,
and the failed-later card refund debt keeps one owed under the Payment row
alone, without `lock(1)`. Every other writer that creates or raises a card
refund row holds `lock(1)` or the Payment row. The runner's claim, FAILED mark
and SUCCEEDED close take no lock, and are safe because they never raise the
owed figure. So a debt committed while the review or the reopen waits is read
after it: the review is refused with the task still OPEN, and the reopen with
the task still DISMISSED (`appeal-card-refund-in-flight-cap.realdb.test.ts`).
The still-owed preview reads it lock-free, as advice. No new key, transaction
or provider call.

**An edit's cash basis reads the card plan's hold-back under `lock(1)`
(ALP-1035).** `refundableCashForModification` (`INV-PAY-117`, `INV-PAY-150`),
the one figure an edit's quote, its options and its settlement size a
reduction from, nets the same merged hold-back the edit's card plan leaves
alone (`readCardPlanHeldBack`: the superseded hold-back, what open card refund
rows owe, unreleased reservations), so no arm (card, credit, hand-back) offers
cash a card refund row already owes. Its readers are the date-change,
guest-removal and batch doors' options and `applyPaymentAdjustments` (a
reduction only), the acceptance re-price's full-reduction route and the batch
door's untiered one. Each holds `lock(1)`, which the read asserts, and its
lodge key; none adds a key or changes its order. The Payment row comes later,
at the freeze (`reserveBookingModificationCardRefund`), so the sizing reads
are not under it, as the open hand-backs and the superseded hold-back were
already read. Every writer that creates or raises a card refund row under
`lock(1)` cannot land in between. A writer holding only the Payment row can: a
duplicate capture's row, a failed-later debt or a late capture's reservation
then reads as held (less offered, the safe side). A refund the runner or a
webhook records moves its cents from owed to `refundedAmountCents`, so the
read re-reads `refundedAmountCents` after the hold-back
(`readRefundedAfterCardPlanHeldBack`, never below the door's figure): a refund
recorded in between is held twice, never missed. The window is closed for
every arm, card, credit and hand-back alike, because all three are sized on
this one figure and it can only err low; no lock or order changes. The modify-quote route reads
it lock-free (`advice`); the save re-reads it. Proven by
`edit-refundable-card-debt.test.ts` and, through the date-change door while an
appeal's card refund is held at Stripe,
`edit-refundable-card-debt.realdb.test.ts`.

**A paid cancellation's refundable base reads the same hold-back, under
every lock it already holds (ALP-1048).** The claim (`claimPaidCancellation`)
reads `readCardPlanHeldBack` once, after its mirror fold, under `lock(1)`, the
lodge key, the member credit-ledger key and the Payment row, in that order
(`INV-LOCK-001`, `INV-LOCK-002`), and nets it from the paid figure its refund,
restore and kept figures are sized on (`cancelCashHeldBackCents`, `INV-PAY-117`,
`INV-PAY-150`); its card plan is handed that same reading. Unlike an edit's
sizing it already holds the Payment row, which every writer that records a
card refund or moves a card refund row's cash takes first, so no refund can
move from owed to `refundedAmountCents` mid-read and no re-read is needed. A
writer under `lock(1)` that raises a card refund row cannot interleave either.
A refund taken as account credit is attributed past the same reading
(`applyLocalRefundAllocation`). No new key, order, participant or provider
call (`INV-LOCK-003`: no site to register). The cancel preview reads it
lock-free, as advice, in one read-only snapshot (`readCancelPreviewCardPlan`)
with the payment's `refundedAmountCents`. It read the payment before that
snapshot, so it sizes on the larger refunded figure: a refund recorded in
between leaves what open rows owe and is counted as refunded, never missed.
What else moves in between (a hand-back closed, a capture taken) can only
make it quote less. Proven by
`door-card-refund-attribution-more.realdb.test.ts` and the route's
`card-refund-shortfall.test.ts`.

**The organiser's cancel of a group plans each child past the same hold-back
(ALP-1060).** Its per-child card plan (`planOrganiserCancelChildRefunds`) and
its Internet Banking plan (`planGroupCancelChildRefund` in `group-cancel.ts`)
each already hold `lock(1)`, and read
`readCardPlanHeldBack` once per child there, netting it with the open
hand-backs (`cancelNotOwnedCents`) from the refundable base. The card plan holds no child Payment row, and the
bank plan holds one only for a child with extras, so each reads the refunded
figure after the hold-back: the card plan's committed refunds, and the bank
plan's `readRefundedAfterCardPlanHeldBack`. A refund recorded in between is
held twice, never missed. The card plan nets the superseded hold-back alone, as
a joiner's own cancel does: its base already counts every child refund owed.
Neither makes a card plan or credit attribution of its own; the debts and plan
each freezes are sized past the reading. Every bank plan is frozen in that
transaction, with or without extras: the lock was already this function's,
and takes no new Payment row. An empty plan with no invoice debt is still not
stored. There is no group preview to match. No new key, order, participant or provider call
(`INV-LOCK-003`: no site to register). Proven by
`organiser-child-cancel-held-back.test.ts`, `group-cancel.test.ts`,
`organiser-child-refund.realdb.test.ts` and
`organiser-extra-group-cancel.realdb.test.ts`.

**An edit's account credit is allocated past the same hold-back (ALP-1056).**
`createBookingModificationCredit`, handed a payment, reads `readCardPlanHeldBack`
after it takes the Payment row and hands its per-charge map to
`applyLocalRefundAllocation` (`INV-PAY-150`), as the cancel's credit branch does,
so a credit never takes a charge's headroom an open card refund row still owes
(`INV-PAY-145`). Its four callers all hold `lock(1)`, which the read asserts:
the date-change, guest-removal and batch doors (`lock(1)`, the lodge key, the
roster-date and member-night keys, the owner's credit key) and the
`EDIT_FINANCIAL_REVIEW` completion's account-credit route
(`resolveManualRefundTask`: `lock(1)`, the booking row, the owner's credit key).
The writer re-enters the member key, then takes the Payment row, then reads:
global, lodge, member, Payment row (`INV-LOCK-002`). The doors' credit is written
before their own card refund row (`reserveModificationRefundDebts`), so the edit
never holds back its own refund. A review credit larger than the cash past the
hold-back is refused and rolls back, the task left OPEN; its refusal re-reads the
hold-back in the same transaction, under the locks the writer took
(`accountCreditWriteRefusal`), to name the refund holding the cash. A door's
credit can likewise be refused inside the late-capture reservation window
(ALP-1054: the reservation lands after the door sized its credit), and the edit
rolls back with nothing written. No new key, order,
participant or provider call (`INV-LOCK-003`: no site to register). Proven by
`member-credit.test.ts` and `edit-credit-card-plan-hold-back.realdb.test.ts`.

**Every hand-back marked paid back under `lock(1)` is allocated past the same
hold-back (ALP-1061).** `resolveManualRefundTask` hands
`applyLocalRefundAllocation` the full reading (`readHandBackAllocationHeldBack`,
`INV-PAY-150`) whenever its transaction took `lock(1)` first
(`resolveManualRefundTask#1`), not only for a card shortfall part: a
cancellation's own hand-back, an edit's, a refund request's, a group
organiser's, a bank-refund re-confirmation and an edit review paid by hand. The
read follows the Payment row the allocation takes, as the shortfall part's
already did: global, then (where taken) the booking row and the owner's credit
key, then the Payment row (`INV-LOCK-002`). Since ALP-1048 the cancel sizes
its hand-back past the cash open card refund rows owe, so its completion now
allocates past the same cash and never raises a charge's refunded total into a
refund another door is about to record. Since #5997 a late capture's
hand-back (#2700; a legacy NULL-kind row by its sentence,
`isLateCaptureHandBackTask`) takes `lock(1)` first too, one predicate deciding
both the lock and the read, so its allocation leaves an open card refund row's
owed cash alone. It is a new `lock(1)` participant on the existing site: global,
then the Payment row its still-owed check takes, then the claim; no booking row.
Every counterpart on the late-capture path takes `lock(1)` first (the #2700
raise, the treasurer hold, the record writer, the free-cash read, a "Paid
another way" close, the approval and keep) or the Payment row alone (the
`charge.refunded` sync), so no new edge. A refusal for want of that cash names the other
refund and the task's own way out (409), the task left OPEN. Its still-owed
check also nets what refunds with no row have reserved on the capture's own
charge (`readUnrowedReservedCentsOnCharge`, under the same locks): the
webhook's own refund of this capture in flight refuses it (409) rather than
spilling onto the kept fee and being recorded twice (#5997 review F2, proven in
`late-capture-in-flight-hold-back.realdb.test.ts`). No new key, order or provider
call (`INV-LOCK-003`: the site's registry reason names it). Proven by
`manual-refund-task.test.ts`,
`cancel-hand-back-card-plan-hold-back.realdb.test.ts` and
`late-capture-hand-back-card-plan-hold-back.realdb.test.ts`.

A cancellation hand-back's completion holds `lock(1)`,
then the booking row, then the Payment row (#4516 M4d), so its cash posts
against the owner. A card shortfall part to check's dismissal, and a disputed
card payment's hand-back's, take the same three before the claim, then withdraw
the R05 (owner decisions, 15 Nov 2026), reading the owner its reversal's
merged-debtor residue moves to under the booking row they hold (#5191); a lost
claim withdraws nothing. The
disputed one re-reads its booking's disputes after the Payment row and answers
them as recorded at that read. The dispute writer serialises on its own
`StripeDispute` row; an event reporting WON takes `lock(1)` first, bounded by
`lock_timeout` (#5197), so Stripe's rare "late win" (lost to won) commits
either before the read (the officer is refused) or after the claim (the late
win reopens the task). It takes nothing else, so no cycle exists. An open,
won or short read refuses, writing nothing. A dispute never reopens to open. The reduce action
(`reduceDisputedHandBack`) takes the same `lock(1)`, booking row, Payment row
and dispute re-read through the same decision, then claims with an `updateMany`
guarded on `status: OPEN` and the amount it read, before the journal's part
withdrawal (under the Payment row it holds) and the audit row; a lost claim
writes nothing. It runs on the shared lock(1) budget (`INV-LOCK-006`), as the
dismissal does, and its route answers contention with the same 503: one
transaction is all it writes, so nothing was saved. A dispute-held edit's hand-back (#5151) is dismissed and
reduced through the same decision and the same three locks (owner decision,
18 Nov 2026), which also re-reads every task on the payment: lost cents go once
across the payment's hand-backs, oldest open task first (`INV-PAY-157`). Every
door that applies them holds `lock(1)`, so two officers on two tasks of one
payment run one after the other and the second reads what the first applied;
an older task's dismissal or reduction never changes a younger one's share. Mark
paid reads the same rule under `lock(1)` and the booking row, before its own
Payment row. No new advisory key or row-lock statement. Every other hand-back writer and the late-cash mint hold
`lock(1)`. An organisation's late-cash hand-back (`organisation-hand-back.ts`)
posts its R05 after the delivery's Payment row, so it reads the owner plainly
rather than taking the booking row: no Payment -> booking edge, and no member
merge moves an organisation's booking (#4516 review C). A later transfer's
hand-back (`later-cash-hand-back.ts`, below) does the same for a member's too.
Re-taking the row later in the same
transaction (the approval's allocation) waits on nothing. The member's request,
the review screen and the booking page read the same figure unlocked, as advice. The provider calls - the
webhook's own Stripe payload, and the cron's read-back
(`reconcilePendingCardRefunds`) - run outside the transaction, and the officers'
alert after its commit.

**Later cash on a cancelled booking's invoice, and a part-payment review's
dismissal (ALP-1117, `INV-PAY-025`, `INV-PAY-108`).** Two writers classified
against the matrix. No advisory key is added, and no order changes
(`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`).

- **The inbound settle** (`syncInternetBankingPaymentsForPaidInvoice`,
  settlement money, global tier) keeps its order: `lock(1)`, the lodge key, the
  owner's credit key for a member's booking, the `Payment` row. Under all of
  them `oweLaterCashAfterCancel` reads the credits, tasks and receipts, and
  writes the further receipt, the task and its refund debt. The reconcile
  re-takes the `Payment` row the settle holds. The debt reads the owner plainly
  after that row, so there is no Payment -> booking edge. A merge tries the
  owner's credit key before it moves a booking. The settle either holds that key
  first, or waited for it and reads the owner after the merge committed. An
  organisation's booking is never moved by a merge. Two deliveries of one report queue on
  `lock(1)`, and the second finds the first's task by its key. While a deploy
  runs both versions, an old server that takes the event for the larger total
  raises no task, leaves no receipt and marks the event done; a later reading of
  the invoice on the new version owes it then.
- **The same settle, when the cancel had settled the earlier money** (ALP-1131,
  `INV-PAY-184`). No key, order or row lock is added. Under the locks above it
  also reads the payment's invoice links, the booking's supplementary invoice
  links, the receipts of other payments on the invoice, the notices already on
  record and whether the settle cancelled the booking for want of beds, all
  plainly, and may write a notice marker (`BookingEvent`) instead
  of a task. Which payments share the invoice is read before the transaction, as
  for the rest of the settle: a link written since is missed, exactly as by a
  delivery that finished just before it was written. The app's own credit
  allocations on the invoice are read twice, both unlocked: before the invoice is
  fetched from Xero, and again after, and the larger reading counts for each Xero
  document. A credit return that commits in between is then still taken off the
  copy that lists it (`reconcileXeroInvoice`). Two deliveries of one report queue
  on `lock(1)` and the second finds the first's task or marker, whose total the
  next notice is measured from. The paid cancel holds `lock(1)` too: a delivery
  after it reads the receipts it left, and a cancel after a delivery reads the
  settled payment, or answers 409 where its claim has gone stale. The email goes
  after the commit by the marker's own claim, one conditional write and no lock
  (`owed-marker-alerts.ts`, shared with the floor alert), from the settle, a
  replay or the inbound cron.
- **The same settle, beside a task an officer closed** (ALP-1136,
  `INV-PAY-188`). No key, order or row lock is added. The payment's tasks, read
  under the locks above, now give their Xero payment ids and what a close as
  "The money never arrived" took out; the notices already on record are read the
  same way. The settle saves the invoice's ids and its receipt's id on the task
  it raises. That close and its reopen hold `lock(1)` too, so a delivery reads
  the task and its receipt both before or both after either. An older server's
  reopen leaves the receipt at 0 until it is finished (below): a delivery between
  the two reads it as holding its cents again, so it writes no second receipt,
  unless a newer task may hold its money or that server has raised one since
  (`asOlderServerLeft`).
  A real transfer delivered before the close is counted as the open task's money,
  so the close stores a reading of the invoice in its own transaction, after its
  claim: one `XeroInboundEvent` insert that takes no lock
  (`queueNeverArrivedReread`). After the commit, outside every lock, the door runs
  that event (`rereadInvoiceOfNeverArrivedTask`), or the inbound job does: each
  claims the event first, so one runs it. That delivery is this same settle.
  For a task that was closed as never arrived the settle also reads its dismissal
  and reopen audit entries (`readNeverArrivedHistories`), under the same locks:
  every writer of one, on either release, holds `lock(1)`, so the newest entry is
  the last act. The reopen and Mark paid read them too, under their `lock(1)`.
  It is a read of committed rows and takes no lock of its own.
  Where the payment has a refund request's task, the settle also reads what each
  put-back of the cancellation's own tasks recorded a request took
  (`readRequestTookCents`, ALP-1218). The put-back that records it reads the
  payment's tasks and their reopen entries after its claim, under its own
  `lock(1)` and the Payment row (`loweredMetadata`), so two put-backs on one
  payment cannot both record the same cents. Reads only: no new key, order or row
  lock.
- **A part-payment review's dismissal** (`resolveManualRefundTask#1`) now takes
  `lock(1)` as its first lock, then the review by the status-guarded claim, then
  the officer's `Member` KEY SHARE. It takes no booking, credit or `Payment`
  row. Its counterparts are the settle's note (`routeLateCashToPartPaymentReview`)
  and the reopen, which hold the same key. After the key it compares the review's
  noted cash with what the officer's screen showed, and refuses with a 409
  before any claim. An older page that names none is compared with the read
  made before the key.
- **The settle's note is guarded on the status and the note it read**, because a
  server on the code before ALP-1117 dismisses without `lock(1)`. A write that
  matches nothing reads the review again, three times at most, then throws, so
  the whole event is retried. It never reports the cash as noted when no row
  says so. An old server's dismissal that commits after the note still closes
  over it, until every server runs this code.

Proved by `later-cash-after-cancel.realdb.test.ts` and
`late-cash-paid-before-cancel.realdb.test.ts`, where a held row shows each side
queued before it is released.

**Stated limit: a failure seen before the refund was ever recorded** (delta
review B-2). `recordRefusedCardRefund` writes a refund it has never seen as
refused, and owes nothing for it: the door that asked for it, told `pending`,
then reads the row refused and keeps its own debt (`INV-PAY-128`'s refusal
path). A first-seen failure cannot tell that door, merely slower than the
webhook, from one that crashed between Stripe and its record; owing it there
would owe it twice whenever the door lives. So a door with no row persisted
before its call that crashes there, its refund then failing, leaves no debt -
as the same crash before the call would. Its booking's state, not this event,
is what an officer reconciles.

**The deploy window** (delta review B-1): the previous release's runner claims
any due card refund row, and knows neither the failed-later key's Stripe reason
(`bookingModificationRefundReasonForKeyPrefix`) nor a slice's `failedRefundIds`
(`parseRefundAllocationPlan`). A failed-later row it claims is re-sent under
the old reason - so if that re-send fails later too it is asked for once more,
not raised dead - and a re-planned row's plan it rewrites loses the failed
refunds it recorded,
so a later "Paid another way" close reads no card-note cover and Xero is
credited twice (listed as over-coverage). Subscribing to `refund.failed` only
once the new release alone serves keeps that event's rows out of the window;
it does not close it, because the new release raises a row from any refund
status it reads - `charge.refunded`, the cron's read-back, a door's replay
(`DEPLOYMENT.md`). In the same window an old release's "Resolved" on a
paid-twice task writes that close record's `reviewContext` whole, dropping the
card-note cover a new close kept there, and an old release's card-note
executor does not subtract the closes' uncovered cash. Either way Xero's total
can drift from the refunds by that close's amount; the Xero reconciliation
report lists the difference for the treasurer to correct.

**Stated limits: the close's card-note cover and the card note's sizing**
(delta review 2). The cover is what the failed refund's card note answered when
the close was planned, kept on the record. It is not re-read: if an officer
later voids or reduces that note in Xero, the close still counts it as covered,
and the reconciliation report shows the gap rather than any note filling it. A
card note the outbox is already *sending* while the close plans is not yet a
link, so the close notes its full share too and Xero is credited twice for that
refund; the report lists it as over-coverage. The card note sizes itself from
two unlocked reads (eligible cash and the closes' uncovered cash) and re-reads
the closes' figure either side of the cash until both agree, so a close that
commits between them is counted on both sides or neither.

## The four-way Dismiss of a bank or cash hand-back: lock(1), the booking row, the Payment row; "not now" takes none (#5355)

A real bank or cash hand-back's Dismiss asks why (`INV-PAY-175`). Each answer
is classified against the writer classes above; no advisory key or lock order
is new, and the one new participant (the unfinished reopen's finish, below)
takes the reopen's own order (`INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`).

- **"Already paid another way"** is the hand-back's completion, unchanged
  (`resolveManualRefundTask#1`): `lock(1)`, the booking row, a cancellation's
  member-credit key where it credits, the Payment row, the status-guarded
  claim, then R14 and the allocation.
- **"The member declined, so the club keeps it" and "raised in error"** are
  settlement-money transitions that must exclude Mark paid, a reopen and the
  paid cancel's netting, so global tier: `lock(1)`, the booking row, then the
  Payment row (`decideJournalHandBackDismissal`, every journal hand-back's
  dismissal, an appeal's bank part included), then the claim
  (`updateMany where { id, status: OPEN }` writing `dismissalOutcome` and
  clearing the set-aside columns), and
  only after a won claim the journal (`recordHandBackDismissal`): the close-out
  (`postHandBackCloseOut`) or the exact withdrawal (`withdrawRefundObligation`),
  each re-taking the Payment row it holds. "The money never arrived"
  (ALP-1136, `INV-PAY-188`) is this dismissal under the same locks and order: it
  reads its receipt before the claim, so a refusal leaves the task open, and
  after the withdrawal sets that receipt to 0 and recounts the payment and the
  journal, under the Payment row it holds. A lost claim posts and audits
  nothing, and stores no reading. A completion of a late transfer's task, or its
  credit on an imported booking, first
  reads the payment's other tasks for one an older server put back and settled
  (`refuseIfOlderServerSettledSameMoney`), under `lock(1)` and before its claim, so
  a refusal writes nothing. A completion reads the receipts of the payment's other unpaid tasks,
  open or dismissed, under `lock(1)`, which every close, reopen and raise of one
  holds, and places its refund on them last, the open ones' at the very end.
  An approved appeal's bank part the member declined (#5740) takes the
  same order and the same claim, writing `CLUB_KEEPS`, and posts the withdrawal,
  never the close-out; no lock, key or order is new.
- **"Not now"** (`setAsideManualRefundTask`) moves no money and changes no state
  another writer reads: one `updateMany where { id, status: OPEN }` writing
  the set-aside columns, no advisory lock, on `LOCK1_HOLDER_TRANSACTION_BUDGET`
  because its claim may wait on the task row behind a closure posting its
  journal. A completion or dismissal that commits first makes it match nothing
  (409); one that commits after it closes the task and clears the set-aside
  columns in its own claim.
- **The reopen** (`reopenInTransaction#1`) keeps its #5197/#5480 order and also
  takes the Payment row for a `CLUB_KEEPS` task, after `lock(1)` and the booking
  row and before the claim, then reverses the close-out
  (`reverseHandBackCloseOut`) before the debt restore. A declined
  appeal's has no close-out, so only its restore posts (#5740). A late bank transfer's
  hand-back takes that row already; closed as "The money never arrived"
  (ALP-1136), its receipt is restored under it before the free cash is read, so
  the claim's amount is capped by the cash the payment then holds. A task that may
  hold its money (`mayHoldMoneyOf`), read under the same `lock(1)`, refuses it first.
  The receipt write comes before the claim, in the same transaction: a lost
  claim throws, so the write rolls back with it. A dismissed task that still
  holds `neverArrivedReceiptCents` under another outcome (an older server closed
  it again) takes the same Payment row and the same restore.
- **The unfinished reopen's finish** (`finishUnfinishedReopen#1`, blue-green
  overlap). An older server's reopen leaves the task OPEN with
  `dismissalOutcome` set and a kept hand-back's close-out live. Every closure
  door (`resolveManualRefundTask`, `setAsideManualRefundTask`,
  `reduceDisputedHandBack`, `giveImportedRefundAsCredit`) checks for that
  under its own locks before its claim and throws, rolling back with nothing
  written; `finishingUnfinishedReopen` then runs a separate transaction in the
  reopen's exact order (`lock(1)`, the task read, the booking row, the task
  re-read, a `CLUB_KEEPS` task's Payment row, or one whose receipt is still at 0),
  claims with `updateMany where { id, status: OPEN, dismissalOutcome,
  neverArrivedReceiptCents }` clearing the outcome, those cents and the set-aside,
  restores the receipt (ALP-1136), reverses the close-out and audits, and the door runs once more. When a newer
  task has replaced a never-arrived one, the same claim closes it again, withdraws
  the debt and audits, so the door then finds it closed (409); it names no officer
  as closing it, so no server puts it back again, and the invoice is read again
  after the commit. Doing it
  inside the door would take the Payment row out of a completion's order (a
  cancellation's after its member-credit key), so it is never inlined. Two
  doors finishing at once: one claims, the other finds it done. A door that
  finds a second unfinished reopen on its one retry answers 409 ("refresh and
  try again") with nothing written.

Reconciled against #5728 (the reopen's restore), #5650, #5647, #5312 (the
kept-capture claim, untouched) and #5722 (migration order only). The inventory
is `advisory-lock-guard.test.ts`; the races are in
`hand-back-dismiss-reasons.realdb.test.ts`.

## An edit against the primary invoice's link: the Payment row lock, no advisory key (#3980)

An edit decides whether to adjust a booking's primary Xero invoice from the
invoice link it read, but the invoice create (`createXeroInvoiceForBooking`)
reads the booking once, calls Xero, and saves the link seconds later, outside
every lock. The two are ordered on the **Payment row** alone (`INV-PAY-136`):

- **The claim.** Every writer that changes a booking's worth and read no
  invoice link makes one guarded write in its own transaction,
  `writeEditOnPayment` (`src/lib/booking-primary-invoice-claim.ts`):
  `payment.updateMany where {id, xeroInvoiceId: null}`, carrying the fee
  increment the edit records (else an increment of 0). `applyPaymentAdjustments`
  makes it for the date, batch, guest-removal and acceptance doors (and the
  finished-stay correction through the batch door); the guests route, the
  review price re-base (`booking-review-price-rebase.ts`) and the school
  pending-adult naming (`school-pending-adult-resolution.ts`) make it
  themselves; the re-base claims against the review closure's own read of the
  link (`paymentLinkRead`), so a link saved between the two reads refuses the
  closure. A count other than 1 refuses the whole change with a 409 and it
  rolls back. The credit election changes no price and makes none.
- **The link's save.** `persistPrimaryInvoiceLink` writes the link with an
  `updateMany` guarded on it being unset, then reads the fee and the booking's
  `finalPriceCents` in later statements of the same transaction, then writes
  its figures onto its own operation row. Finding the link already set, it
  reads the row: the same invoice is a second save (a stale-RUNNING reset
  retried, or two runs at once) and stores nothing, so the first save's figures
  stand and the create re-checks from them; a different invoice is overwritten
  and measured, as before. Where an officer named the invoice (ALP-1198), the
  save takes `lock(1)` first: see "The booking invoice an officer names".
- **Why it holds.** Whichever writes the Payment row second waits for the
  other's commit and then sees it. A claim made first has committed every
  booking write with it, so the save's later read of the booking holds it; a
  claim made second re-evaluates its `xeroInvoiceId: null` predicate after the
  wait (Read Committed), matches nothing, and is refused. Two saves of one
  invoice serialise the same way, and the second finds the link set. An edit
  that committed before the create's read is in the invoice's lines; the
  create's read is one REPEATABLE READ snapshot (`xero-primary-invoice-read.ts`),
  so an edit committing between its statements is in all of them or none.

**Order.** The edit doors already take global `lock(1)`, then
`acquireLodgeCapacityLock`, then any member keys, and write the Payment row
inside that (`INV-LOCK-002`); the claim is one more Payment-row write in that
position, as it is for the re-base and the school naming under their own keys.
The link's save takes no advisory key and no lock after the Payment row but its
own operation row, which no edit writes, so there is no cycle. No new advisory
key, no raw row lock and no migration: it is an ordinary status-guarded
`updateMany`, like the finished-stay fee write it generalises
(`recordFinishedStayFeeOwed`, #3955), which still runs and now always matches
behind the claim. A long edit holding the Payment row can make the link's save
wait past its transaction budget; the create then fails and its retry replays
Xero's idempotency key, gets the same invoice back and saves the link.

**The other link writers.** Five more writes set `Payment.xeroInvoiceId`, and
each takes the same row, so a claim queued behind one finds the link and is
refused: the inbound "invoice paid" match (guarded on an unset link) and its
settle (`xero-inbound/invoice-paid-effects.ts`, an unguarded update under
`lock(1)`), the inbound payment's canonical link (`xero-inbound/payment.ts`,
where none is set), the reconcile mirror of a primary transaction's invoice
(`payment-transactions.ts`) and an operator's field repair
(`xero-booking-repair-passes.ts`). None stores figures, so an edit that claimed
just before one of them is not measured, like any invoice linked without stored
figures. The census `primary-invoice-claim-call-sites.test.ts` lists every
write that sets the link and every writer that claims.

**Not covered.** A change on a booking with no Payment row has nothing to
claim. The create needs a Payment row to run, and such an edit is still marked,
so one that commits before the link is in the worth read back.

Proved against PostgreSQL in `primary-invoice-edit-race.realdb.test.ts`: the
create held between its read and its link save while a price increase and a
reduction commit (gap invoice, treasurer task); an edit paused right after its
claim, with the create's real link save seen queued behind it (by
`pg_blocking_pids`) and, once the edit commits, reading its worth back; and an
edit queued behind a held link save, refused.

## A Stripe dispute's record (#4911)

A `charge.dispute.*` event (`INV-PAY-154`) keeps one `StripeDispute` row per
Stripe dispute id (`recordStripeDispute`, `src/lib/stripe-dispute.ts`):

- **Claim.** The charge's PaymentIntent is read from Stripe first, outside any
  transaction. The row is then inserted with `createMany` and
  `skipDuplicates` on the unique dispute id, so two first deliveries insert one
  row.
- **Merge.** Each event then locks that row alone (`SELECT 1 … FOR NO KEY
  UPDATE`, the strength its UPDATE takes), re-reads it and merges the event's
  snapshot. An event older than the one already applied changes no status;
  the withdrawn and reinstated sums only grow. The merge touches no booking,
  payment, credit or capacity row. An event reporting WON first takes
  `pg_advisory_xact_lock(1)` (`applyEvent#1`, #5197), bounded by `lock_timeout`
  (a timeout writes nothing and the webhook answers 500, so Stripe
  redelivers), so a move from LOST to WON never commits between an officer's
  dispute read and claim in Dismiss or Reduce of a hand-back on the payment.
  Global key, then the dispute row; nothing after it.
- **Alerts** are once-ever claims (`sendAdminAlertOnceEverWithTakeover`) sent
  after the merge commits, outside the row lock.
- **A late win's reopens** (#5197) run after the WON merge commits and before
  its alert, each in its own transaction through the officer's reopen core
  (`reopenHandBackAfterLateWin`): `lock_timeout` first, then `lock(1)`, the
  booking row, the Payment row, the dispute re-read, the status-fenced claim,
  the restored R05 and a (dispute, task) `AlertCooldown` marker. A lock wait
  past the bound, or a refusal, leaves the task dismissed and the alert names
  it; nothing is retried in the webhook.
- **Readers.** Every card-refund door (`processRefund`,
  `refundPaymentTransactions`) and the paid cancel read the holding disputes
  through `disputedCaptureCents`, without locking the dispute row; the cancel
  reads them inside its claim, after its own locks. A dispute recorded just
  after a cancel's read is not seen by that cancel: its card refund is then
  stopped at `processRefund`, which re-reads before every Stripe call, and the
  recovery row is handed to the treasurer (`unretryableRecoveryCause`). An
  account credit committed in that window stays, and the dispute's Finance
  alert is what tells the treasurer to check it.

## Stripe refund-note link repair: no advisory key, the Payment row first (#2901, ALP-923)

`applyStripeRefundNoteLinkRepairs` (`src/lib/xero-refund-note-link-repair.ts`,
operator CLI `scripts/xero-refund-note-link-repair.ts`) flips
`XeroObjectLink.active` on a Stripe payment's `REFUND_CREDIT_NOTE` links —
local mirror rows only, no money column, no booking status, no provider call.
Under `INV-LOCK-001` that composes no settlement-money or capacity transition,
so it joins no advisory cohort and takes no advisory key; this section is its
registration as a money-adjacent writer with no advisory key (the
advisory-lock census only enumerates sites that DO take one, so it is
structurally blind to this class).

**The Payment row (ALP-923).** When it deactivates the note the payment's
pointer (`Payment.xeroRefundCreditNoteId`) names, the repair repoints the
pointer, so it is a pointer writer too. Each payment's transaction therefore
takes that payment's row first (`lockPaymentForRefundedTotal`, `FOR NO KEY
UPDATE`, with `PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`), then re-reads the payment
and re-plans under it, then claims its links (`INV-LOCK-002`: Payment, then
link, the order of the create's record, an explicit void and the adopters).
One payment per transaction, so one row and no sort. The repoint takes the
newest remaining active note that may be the payment's one note (never a
per-refund or voided note, `newestLiveCanonicalRefundNoteId`, the choice the
void's own pointer release makes; it excludes the notes
`neverCanonicalRefundNoteIds` names, the set `adoptCanonicalRefundNote` refuses,
so the two never disagree) and writes it through
`adoptCanonicalRefundNote` under that row; none, or a refusal, writes null,
never the deactivated note. The statement is the existing helper, so the
row-lock inventory and `INV-LOCK-003`'s Tier-2 registry are unchanged, and the
lock guard's pointer census no longer lists the repair.

Before ALP-923 the repair read the newest active note without the row and wrote
it with a plain update. An inbound void of that note (webhooks arrive while the
operator holds the outbox drain) could lock the Payment row, find the pointer
still on the old note so release nothing, and commit; the repair's update,
queued on the row, then wrote the voided note into the pointer until the
nightly heal (#4161). Now a void that holds the row commits before the re-plan
reads its note, and one that arrives later waits and releases the pointer the
repair wrote. `xero-refund-note-link-repair-void-race.realdb.test.ts` races
both orders against real PostgreSQL.

No writer waits on this Payment row while it holds one of the payment's
refund-note links: the #4161 heal takes the Payment row `NOWAIT`, and a
status-less or kept-void link write tries it `SKIP LOCKED`. The repair can
still meet a live link write that retires a sibling link (link to link, not
new); PostgreSQL aborts one side and the repair reports the payment skipped.

The counterpart that makes it dangerous anyway is the outbox executor:
`createXeroCreditNote` reads `sumCoveredRefundCreditNoteCents` **outside any
transaction and under no lock**, then spends multi-second provider time before
creating the note. Joining global `lock(1)` here would therefore exclude
nothing — cohort membership only serialises against writers that take the same
key — and holding a transaction open across the executor's provider calls is
the shape this document forbids. The mechanisms that do the work instead:

- **Still-executable-operation refusal**: a payment is refused at plan time —
  and the check repeated inside the apply transaction — while ANY outbound
  `CREDIT_NOTE` operation row that could still drive `createXeroCreditNote`
  exists for it: a `CREATE` in PENDING/RUNNING/WAITING_PAYMENT (the outbox
  executor's lifecycle, which never reads `replayable`), a still-`replayable`
  `CREATE` in FAILED/PARTIAL (manual retry and requeue accept exactly that
  combination, and the credit-note retry branch performs no claim-first
  status flip, so it mints while the row still reads FAILED/PARTIAL), or a
  `REQUEUE` row in PENDING/RUNNING (the background retry drain executes the
  ORIGINAL operation while the original's own row never changes status).
  Every mint path therefore holds a matching row for the whole provider
  call. A FAILED/PARTIAL `CREATE` marked non-replayable is terminally dead —
  nothing can execute it again — and does not block, which matters because
  no operator action ever moves it out of FAILED/PARTIAL;
  SUCCEEDED/CANCELLED rows cannot re-execute and never block either.
- **Exact-count status-guarded claims**: the `updateMany` claims pin
  `active: true/false` and the matched counts must equal the plan exactly; a
  row a concurrent writer already flipped rolls the whole payment back.
- **Post-claim coverage verification**: the transaction re-sums coverage
  through `sumCoveredRefundCreditNoteCents` after its claims and must land on
  the plan's promised total, so a link a concurrent writer *inserted* after
  the in-transaction re-plan (the executor completing) also rolls the payment
  back rather than compounding with it.
- **Operator window**: the runbook has the operator hold the Xero outbox/cron
  drain during `--apply`. The residual sub-second window (executor past its
  coverage read but not yet committed when the repair commits) is accepted and
  is no longer silent: the reconciliation report's
  `overCoveredStripeRefundPayments` drift class flags the outcome for repair.

The tolerated counterpart reads are additive-only: every other refund-note
writer only ever ADDS active coverage, whose worst case (coverage above the
target) suppresses further enqueues and is now reported as drift, never
compounded by this repair.

After each payment's commit (#5466) the repair runs the lock-free shared-note
recount for each edit note of that payment's booking
([below](#a-shared-edit-notes-recount-after-a-direct-row-changes-lock-free-5466)):
no lock, key or order is added, and the apply transaction is unchanged.

## A shared edit note's recount after a direct row changes: lock-free (#5466)

Since #5466 an edit's credit note that two payments reach counts on the payment
of the booking the edit was raised for, its anchor, whatever rows other payments
hold (D1). What that anchor's clamp or card cap leaves out counts on the payment
whose invoice the note paid (D2), so a recipient B's figure reads anchor A's
whole figure (`shared-note-owner.ts`, `INV-PAY-126`). B's decision reads A's
links and A's `Payment` row without locking A, in whatever snapshot or
transaction decides B; it writes only B.

Who recounts what, after its own commit:

- **The note's own sync** decides a bank-transfer recipient under its row (the
  allocation write, the removal, the status write) and then, lock-free, acts
  on the anchor from what is stored (`anchorDecisionOfSync`). It recounts the
  anchor when the sync names another payment, when an allocation link of the
  note, on or off, is on an invoice that names another payment (an older one
  included), or when the note's own link reads cancelled. When the only such
  link is a switched-off one on an invoice naming the anchor itself, it
  recounts just the payments the anchor's other notes spill into: the removal
  already decided a bank anchor under its row, and a card anchor's total
  cannot fall from Xero. Stored, never what one attempt changed, so the retry
  of an event whose recount failed after its removal or void committed acts
  the same way. A sync that names no payment, of a live note whose every
  allocation link is on and on its anchor's own invoice, does nothing (#3979).
  The sync raises a payment's floor alert once (#4449, `INV-ADDPAY-021`): the
  recount reports every payment it decides before deciding it (`onRecount`),
  the anchor and the spill recipients its follow-on recounts reach included,
  and the alerts the writes held for those are dropped, so the recount's own
  alert is the one sent. An anchor unallocated only from its own invoice is
  decided by a sync only when that sync names it, and then once; a sync that
  names no payment recounts only its spill recipients, so neither that sync
  nor its retry alerts the anchor twice. A recount that fails after reporting
  sends nothing for those payments; the event's retry decides them and alerts
  then. The cost is one
  more recount, of the anchor or of its spill recipients, at each sync of a
  note that ever had an allocation on another payment's invoice or on its
  anchor's own one later switched off, or is cancelled.
- **Any recount of an anchor** (`repairRefundedPaymentBusinessState`, the
  inbound sync's and every writer's) then recounts the payments its notes spill
  into, once, with `followSpills: false` so a chain of notes never loops, for
  every note it anchors that is allocated to another payment's invoice, even
  one it counts at $0 now. A lost claim there is returned with the anchor's
  own.
- **A row on A turned on or off outside the sync** changes only A's figure and
  what it spills. The resolve withdrawal (`lock(1)`, then A's row, the link
  last, as before) and the nightly canonical-link cleanup run
  `recountPaymentsSharingNote` (`xero-inbound/shared-note-recount.ts`) and
  return a recount that did not settle in their results; the Stripe
  refund-note link repair runs it too, after each payment's commit, for each
  edit note of that payment's booking (a refund note switched back on beside
  an edit note moves what the card's cap leaves to spill).
- **Writers that change A without a recount** (a Stripe refund, a refund note
  recorded or its status written, a link backfill, the booking repair's link
  writes) leave B at its figure until A's next recount, as they leave A: the
  Xero sync of a credit note that names A, or one of the recounts above. After
  a late Stripe refund of a note A spilled, card A and bank B both show that
  $50 until then.

Each recount is `repairRefundedPaymentBusinessState` with no note being synced:
reads outside any transaction, writes through its claim on each payment's row
as read (status, totals, `updatedAt`), re-runs once from scratch when the claim
is lost. A recount that lowers a bank-transfer total takes the `Payment` row
first and writes the same claim in one transaction (#5561). It joins no advisory
cohort and takes no key (`INV-LOCK-001`); no lock order changes
(`INV-LOCK-002`); nothing is registered (`INV-LOCK-003`). No provider call. The
writers' own transactions are unchanged.

What keeps B right beside B's other writers:

- **A kept settle or an allocation write holding B's row** (#4449, #5251) reads
  A's rows and A's `Payment` row in its transaction at READ COMMITTED, so a
  change to A committed after that read is not in the figure it writes. A's
  recount runs after its own commit: if it reads B's row before the settle
  commits, its claim loses to the settle's `updatedAt` and its re-run reads
  both commits; if after, it reads both. B ends at the figure A's committed
  state gives.
- **The links' decision** reads a payment's own rows, its allocations and every
  note's owner in one snapshot (#4370's, on the root client) or until two
  readings agree (in a writer's transaction), so the owner is never read apart
  from the rows it judges.

**The anchor is decided outside any lock (stated limit).** The writers that
decide a recipient B under B's `Payment` row (the allocation write, the
removal, the status write) never lock the anchor A: A is decided after their
commit, by the sync's recount, through its claim on A's row. Between B's commit
and that claim, A's stored total is still the figure before the change, and a
cancellation of A (`lock(1)`, then A's row) that commits in between refunds
from it. Example: bank A paid $400 and its $50 edit note is newly allocated to
B's invoice. A still reads $0, so the cancellation refunds $400, not $350, and
the club pays the $50 twice (once on B's invoice, once in cash). Removing an
allocation does the reverse: A still reads $50 and is refunded $350, not
$400. The window runs from B's commit to the recount's claim on A in the same
sync, normally milliseconds; if that recount fails, until the event's retry
after its backoff. The recount (its claim lost to the cancellation, then its
one re-run) or, failing it, the retry, which decides A from the stored links
(`anchorDecisionOfSync`), sets A's stored figure from what both writers left. Cash
already refunded is not taken back, and nothing alerts today: in the added
case A's links read $450 and are clamped to $400 with only a warning in the
log; in the removal case A ends at $350 refunded on a cancelled $400 booking,
no floor alert fires, and the owner report does not list it. Only reconciling
the bank statement against Xero would show it. Locking A beside B, the
`Payment` rows in id order, closes the window; it changes this writer index and
the lock inventory, so it is its own issue,
[#5685](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/5685).

`xero-shared-note-counted-once.realdb.test.ts` drives each writer and the
follow-on recount; removing any of those recounts fails it. No new lock, so the
lock inventory tests are unchanged.

## Refund-note link heal (#4161)

The nightly `link-cleanup` (`cleanupStaleCanonicalXeroObjectLinks`,
`xero-hardening-canonical-links.ts`) heals two shapes of refund-note mirror
whose recorded Xero status is VOIDED or DELETED: an active one (#4161), and an
inactive one its own payment's `xeroRefundCreditNoteId` still names (#4192).
It writes only `XeroObjectLink.active` and that pointer: no money column, no
booking status, no provider call. Under `INV-LOCK-001` it joins no advisory
cohort and takes no advisory key, so `INV-LOCK-003`'s Tier-2 registry has no
entry for it; its row lock is in the advisory-lock guard's row-lock inventory.

Each heal is its own short transaction. It locks the link row
(`SELECT 1 … FOR UPDATE NOWAIT`), then the Payment row
(`SELECT 1 … FOR NO KEY UPDATE NOWAIT`, the strength the pointer's own UPDATE
takes), and re-reads both under the locks. It writes nothing unless the link
is still the mirror the scan saw and, for the inactive shape, the pointer still
names it. It then calls `upsertXeroObjectLink` with that client, which writes
the link and then the payment it already holds: link, then Payment, the order
of the funnel's own pointer release for a kept void (#4046).

**The accepted inversion, and why it cannot deadlock.** These writers take the
same two rows Payment first, inside their own transactions:

- the refund-note create's record (`recordCreatedRefundNote`, from
  `createXeroCreditNote`): the Payment row (taken first for every note since
  #4656), its claim of its own operation row (#4426), its freshness reads,
  the pointer, then the link write, whose single-canonical rule updates the
  payment's other active links;
- the outbox enqueue's existing-note branch
  (`enqueueXeroRefundCreditNoteOperation`, "already linked"), given the
  caller's transaction (a group cancel or an edit review's refund leg): the
  Payment row through the shared adoption
  (`adoptExistingRefundNoteUnderRow`, ALP-917), the pointer, then the link
  write. Without a transaction it is one of the four writers below;
- a refund-note repair's completion that adopts its note (#4279,
  `completeUnderPaymentRows`): the Payment row, its claim of its own
  operation row, the pointer, then the link writes;
- the #2901 Stripe link repair's apply (ALP-923): the Payment row, its
  re-plan, its link claims, then the pointer through `adoptCanonicalRefundNote`.

Four other writers take Payment for the pointer alone (#5310, ALP-917): the
create builder finding an existing note, the inbound sync finding one eligible
payment, the outbox enqueue's "already linked" branch with no caller
transaction, and the booking repair's field backfill
(`applyLocalRefundCreditNoteFieldRepair`). `adoptExistingRefundNote` locks
Payment with the usual row wait budget, re-reads the pointer the writer decided
on, then calls `adoptCanonicalRefundNote` in that transaction; a pointer that
already names the note writes nothing and answers `alreadySet`. None holds a
link lock while waiting; their link writes keep their own transactions.

The heal never waits on Payment while it holds the link: `NOWAIT` turns a held
Payment row into SQLSTATE 55P03 at once (`isPostgresLockNotAvailable`), the
transaction rolls back having written nothing, and the heal is reported as
deferred for the next nightly run. The link row is taken `NOWAIT` as well, so
a writer holding it (an enqueue inside a long group cancel) defers the heal
rather than expiring its transaction. The heal waits on no lock at all, so it
can never be one side of a deadlock cycle and never rolls back the other
writer. A real-PostgreSQL proof
(`xero-refund-note-void-pointer.realdb.test.ts`) holds the Payment row on
another connection and shows the heal deferring at once and healing on the
next run. Separately, the heal also defers while the payment has a
credit-note operation that could still mint (the #2901 repair's refusal,
`findBlockingRefundCreditNoteOperationId`), so a create's later record never
finds the mirror half-healed. The writers' order is kept rather than
reordered: the create's one-transaction record is `INV-PAY-111`'s, and the
enqueue joins its caller's transaction. An explicit void
(`upsertXeroObjectLink`, when the caller names the refund credit note VOIDED
or DELETED) takes that same order (#4200): the Payment row
(`lockPaymentForRefundedTotal`), then the voided note's link. Its own
transaction uses the Payment row's budget. The heal still takes the link and
then the Payment row `NOWAIT`, so a void that already holds the Payment row
defers the heal instead of waiting on it.

## Retiring a refund note Xero cannot find (#5233)

The operator's **Retire** on a note **Sync from Xero now** could not find
(`retireRefundNoteXeroCannotFind`, `src/lib/xero-refund-note-not-found.ts`,
`INV-PAY-172`) adds no lock and no lock key (`INV-LOCK-001`, `INV-LOCK-003`
unchanged). Its connection check and its one live read of the note run before
any transaction (`INV-INT-003`). It then records a DELETED reading through the
inbound sync's own writers, so it races only counterparts a void already
races. The links are the void's own (`creditNoteReadingLinks`; not #4347's
account-credit links), and `writeCreditNoteLinks` writes them. A
`REFUND_CREDIT_NOTE` link, the operator's own or another payment's (one that
shares the note, or whose pointer alone names it), goes through the funnel's
explicit-void path in its own transaction: that payment's row through
`lockPaymentForRefundedTotal`, then the link `FOR UPDATE`, the pointer released
in that transaction (`INV-LOCK-002`). A `REFUND_REQUEST_CREDIT_NOTE` link is
not an explicit void (`explicitRefundCreditNoteVoid`): it takes its own link
row only (`keepStoredRefundNoteVoid`). A modification note's link is written
under the Payment row of every bank-transfer payment its allocations name,
each total decided again under its row (#5251). As the sync does, a second
pass (`refundLinksForUncoveredPayments`) writes a `REFUND_CREDIT_NOTE` link the
same way for a payment whose pointer was set to the note after the links were
listed. Then `recountAfterCreditNoteReading`, the same function the inbound
sync calls:
`retireUnlistedCreditNoteAllocations` turns the note's allocation links off
(each payment's row, then its link; #5289 A), and
`repairRefundedPaymentBusinessState`, with its own claims, recounts the linked
payments, those whose mirror the void turned off and those the removal
decided. `judgeRefundNoteWrite` applies DELETED over any stored status. A retry
repeats the same writes and recount; nothing new is claimed. A retry whose
recount is owed may confirm another tenant after a reconnect; it takes the
same live read there first and the same locks. Once the recount
finishes, the closing write (`markRecounted`, #5678) marks only links still
carrying this retirement and still owing its recount. It is one autocommit
update for each link, so it never holds one link while it waits for another
(`INV-LOCK-002`), and it takes no Payment row: its WHERE needs this
retirement's own marker, so it cannot re-retire a link an Undo restored.

Every link write of a retirement, its first and its second pass, is asked
first (`stillThisRetirement`, #5678). `writeOneLink` opens one transaction
that takes the retiring payment's row and the link's own Payment row, ids
sorted, then the link, never `lock(1)` (`INV-LOCK-002`); a modification note's
write adds the retiring payment's row to the rows it already takes. Under them
Finish recount needs the same `retiredNotFoundInXero` (its `retiredAt`) still
standing, and refuses a link an Undo already restored. Undo holds the same
Payment row, so whichever commits first decides. An inbound sync's writes are
never asked.

A later write of a marked modification link (`keepRetiredModificationNote`,
called from the funnel's normaliser) reads the row, and only for a marked one
calls `keepStoredRefundNoteVoid`, which locks that link row in the write's own
transaction before judging: no new statement, and after any Payment row the
caller holds (`INV-LOCK-002`). Stated limits: the marker check reads before
that lock, so a live reading racing the retirement's own first write can
still land; it would contradict the not-found read the retirement just made.
Two operators retiring the same note at once: the later first write replaces
the earlier marker, actor and `retiredAt`. Any further write of the earlier one
is refused and told another officer retired the note. Its closing write matches
only links the later attempt has not rewritten yet, so the later attempt
finishes the recount.

## Undoing a refund-note retirement (#5678)

Finance's **Undo retirement** restores the original note and closes any open
re-confirmation items, without another payout or Xero create
(`undoRefundNoteRetirement`, `src/lib/xero-refund-note-undo-retirement.ts`,
`INV-PAY-189`). Its live note and invoice reads are pinned to the confirmed
organisation, outside every transaction (`INV-INT-003`). It shares the
hand-made-note verifier and post-commit recount, not copies (`INV-SSOT-001`).

**Global-cohort writer (`INV-LOCK-001`).** It must exclude the nightly
follow-up, an officer's answer, a second Undo and replacement/spare decisions,
which change the same refund detail and note cover. No new advisory key,
lodge key or member key. Order (`INV-LOCK-002`):

1. For each open follow-up, in id order, `resolveManualRefundTask` takes
   `lock(1)`, then the Payment row, then links. Its internal
   `retirement-undone` answer re-reads the retirement and replacement cover
   under those locks. Refund allocation, bank line, total, completion and
   link restoration commit together. With several picks the last restores
   the shared note; earlier completions keep it retired and take the
   `bankRefundVoid` marker off its link (`reopenRetiredNoteForPicks`), so an
   undo stopped between them leaves each freed refund on Stuck States to pick.
2. Each completed follow-up frees its unique occurrence key with
   `#undone:<taskId>`. A retire, undo, retire sequence can claim a new follow-up;
   readers still count the completed refund while its note is live.
3. Links no open follow-up holds are restored in one transaction:
   `restoreLinksWithoutFollowUp` takes `lock(1)`, Payment rows in sorted id
   order, then re-reads all links and checks replacements before touching them.
   A newly discovered payment or open follow-up restarts discovery. Payment
   links precede other models, ordered by model, local id and role
   (`inRestoreOrder`). Each bank payment's refunded total is then decided
   under its row, by the recount's own `decideBankTransferRefundedTotal`. `recordRetirementUndoneBy` writes the audit row, one for
   each booking (officer, reason, organisation, note and each retirement
   lifted), in this transaction,
   and in the resolver's when it lifts the last links, so the markers never go
   without it. The route adds a row with the final figures after the recount.
4. Both paths use `claimRetiredRefundNoteLink`: a guarded update requiring
   `retiredNotFoundInXero` and stored DELETED, then the live write through
   `upsertXeroObjectLink`. It removes retirement and void-answer metadata and
   leaves `retirementUndone` with `recountOwed`. A lost claim aborts that
   transaction with no side effect. The guard matters most for a refund
   request's note, whose void takes only its link row.

**Total before the commit.** A paid cancel and a refund request's approval take
`lock(1)`, then the Payment row, then read `refundedAmountCents` to work out
what is left to refund. A live note beside a total that leaves it out would let
either pay the note's refund again, while the recount runs or for as long as it
keeps failing. So step 3 writes the total with the links. It makes no Xero
call, and it counts the note's own link without needing the payment to have an
invoice of its own. The recount after the commit still reads the note's
allocations and sends any alert; a part of the note allocated to another
payment's invoice comes back only then. Step 1 decides it the same way, in the
completion that restores the links: the refund allocation rebuilds the total
from the refunds on record, which leaves out any an older note alone records.
Card totals never follow a note (`INV-PAY-126`).

**Counterparts.** The nightly follow-up and ordinary answer wait on `lock(1)`
and re-read: follow-up first means Undo closes its item; Undo first leaves
no retired note to unwind. An answer that replaced the note first makes Undo
refuse; an answer arriving after Undo finds the item closed. A second Undo
finds no standing retirement. Card answers and spare decisions also take
`lock(1)`, with link locks last and NOWAIT. Retirement and an explicit inbound
void take the Payment row then links: the later waits there. A real void
received after Undo can deactivate the note again; one received first overtakes
the guarded claim. A live inbound write takes its link row and applies the
ordinary reading rules. Finish recount and the closing `markRecounted` cannot
recreate a marker Undo removed (see the retirement above). Stated limit: a retirement still running its recount
when an Undo commits can turn the note's allocation links off again; the
note keeps counting, and Sync from Xero now puts them back.

**What replaced the note.** `refuseReplacedRetiredNote` compares a booking
change's note only with newer notes and unfinished creates of the same review
scope (`linkReviewTaskId`, `queuedReviewTaskId`). On a payment it measures cover
against the refunds a refund note answers (`refundNoteCashCents`): a card
payment's `resolveRefundNoteEligibleCash`, and a bank payment's refund detail
less account credit, card refunds of money Xero never had and the refunds
whose notes have another role (`bankRefundsOfOtherNotesCents`). It refuses first where another live or
hand-resolved note names the same hand-back and the notes come to more than it
paid (`noteOfSameHandBack`). Stated limit: a duplicate older than the
retirement that names no hand-back is refused only above the payment's whole
refund detail, since the records stood that way before. Where the records do not hold the note's
refund beside the others, it also refuses while another note's follow-up may be for the same refund.

**The payment's open hand-backs** are asked about under the same locks, in one
rule (`openHandBackRefusal`). It refuses where the refunds with the note, plus
every open hand-back, come to more than was paid, whenever each was raised. It
names the item last raised or put back (a put-back's audit row gives its time),
because an older one was right without it. Counted but never named are a refund to re-confirm, which
is the refund itself, and a later bank transfer's own (`isLaterTransfersTask`),
whose cash is in what was paid; neither stops an undo by itself. A booking
edit's on a cancelled booking cannot be dismissed, so it is named only where it
would still be too much alone. A hand-back that fits can still leave the refund
out, as where a cancellation gives back only part. So where the records do not
hold it, and always for a refund request's note, one raised, or put back on the
queue, since the retirement refuses too, unless it is an edit's, which is held
to what was paid. A put-back takes nothing off an item the payment still holds,
so the refusal has the treasurer work out what is owed before one goes back. An organisation's first late transfer counts as a
cancellation's: its hand-back can be sized from the refunds on record. An edit
priced after the undo reads the restored total under `lock(1)`, which the undo
also holds, so it is held to what is left. A card payment is never asked, as
Stripe's refunds decide its total.

A refund known only from its note (`knownOnlyFromThisNote`) comes
back beside others of different amounts, noted before or since, up to what was
paid. Where the other notes already pass the refunds on record, one noted since
must name the hand-back it answers, or the undo is refused and the records
checked. A note that itself names a hand-back which paid its whole amount, on
record beside those the other notes name, comes back beside an older note known
only from itself (`answersItsOwnRefund`), unless a note naming no hand-back could
be a second copy of it: one for its amount, for that amount with refunds on record
no note names, or for an amount that cannot be read. Stated limits: several
unnamed notes that add up to it are not looked for, and a note that names no
hand-back stays refused there. A
follow-up proved to be for the same refund (both notes name one hand-back, for
one amount) is closed with the note's own.

After any committed change, `reconcileHandMadeNoteAfterRecording` re-reads
outside locks and runs the existing inbound recount, including previously
allocated payments. Each follow-up is atomic, not the whole multi-payment
undo; marked links and open items left after interruption allow retry, from
any payment of the note. `clearRecountOwed`, one autocommit update for each link
after the recount, clears only the undo it recounted, so an undo stopped
before then is finished by a second press on the page still open. A refreshed
page has no retirement to offer; Sync from Xero now does the same recount there
and leaves the mark, which costs one more recount at most.
A failed closing read is reported, not rolled back across earlier commits.
Registered direct site (`INV-LOCK-003`): `restoreLinksWithoutFollowUp#1`;
follow-up completions reuse the resolver's registered site. Pinned by
`xero-refund-note-undo-retirement.realdb.test.ts` and the other
`xero-refund-note-*.realdb.test.ts` race suites.

**Upgrade overlap.** A server still on the version before #5678 closes a
retirement with an unguarded write, so one finishing beside an Undo could
retire the note again. The records then read as an ordinary retirement: a
second Undo restores it.

## Retiring a deleted Xero payment's link (#4531)

The inbound invoice and credit-note reconcile retires a `PAYMENT` link once Xero
confirms its payment DELETED (`retireDeletedXeroPaymentLink`,
`xero-inbound/deleted-payment-links.ts`, `INV-INT-031`). The scheduled re-check
`recheckPendingDeletedPaymentLinks` (run by the inbound cron cycle) and the
operator backfill `applyDeletedPaymentLinkBackfill` use the same write. So do
the marker writes on a candidate Xero could not judge (mark, count a failed
answer, clear on live). They write only `XeroObjectLink.active` and that link's
metadata: no money column, no booking status, no pointer. Under `INV-LOCK-001` it joins no advisory cohort and
takes no advisory key (`INV-LOCK-002`, `INV-LOCK-003` unchanged), and it takes
no explicit row lock.

- **Provider call outside any transaction.** The reconcile is not wrapped in a
  transaction (its callers: the stored-event worker under the event's
  status claim, the incremental cursor, "Sync now", the bank-refund void
  answer, and "Resolve by hand" on a Xero operation, which reconciles the
  credit note it names). The confirming `GET /Payments/{id}` runs between its
  short link writes, never inside one (`INV-INT-003`). It is one attempt: it
  never sleeps on a rate limit and never arms the process-wide outage breaker
  (`DEFERRABLE_XERO_READ`).
- **The claim.** One statement per link:
  `updateMany where { id, xeroObjectType: "PAYMENT", active: true, metadata = <as read> }`.
  A concurrent writer that changed the metadata, or retired it first, makes
  the count 0. The retire then re-reads and tries once more over the fresh
  metadata, or stops if the link is already inactive. It never overwrites a
  field it did not read. DELETED is terminal in Xero, so retiring over a
  newer reading is always right.
- **No counterpart deadlock.** It holds one row lock for one statement and
  waits on nothing else. The link funnel's canonical rules
  (`deactivateOtherCanonicalLinksWithClient`, the `REFUND_PAYMENT`
  single-active rule) run only for a write that leaves its link active, so the
  retire never retires a sibling.
- **Stated limit.** A reconcile holding a payload read before the deletion can
  upsert the link live after the retire, because the funnel takes no row lock
  first. The link is then a candidate again on the next read of the document,
  and the backfill finds it.
- **Counterpart readers, and the hold-back that protects them.** Writers that
  skip re-sending a payment while an active link records it: the booking
  change's card receipt (`recordAdditionalCaptureReceipt`), the primary
  invoice's PARTIAL payment repair (`recordedRepairPayment`) and the kept late
  capture's invoice, each on the link's own record. Two more read across
  records on one booking: a receipt refuses while a supplementary invoice's
  payment link is active (`bookingHasPaidUnnamedSupplementary`), and a
  supplementary invoice reads the receipts' links (`anchorCaptureHasReceipt`).
  Their payment is made by a separate operation that writes the link before
  the parent completes, so a parent whose completion failed retries with the
  link in place. The retire therefore never runs while an operation matching
  `rerunnableOperationWhere` (live, or FAILED/PARTIAL and still `replayable`,
  with `manuallyResolvedAt: null`) sits on the link's own record, or, for a
  supplementary payment link or a receipt's link, among the booking's open
  receipts or supplementary invoices (`findRerunnableOperation`). It is asked
  immediately before each guarded `updateMany`, not under a lock or in one
  transaction with it, and no writer can invalidate the answer in between. An
  operation leaves the set only by finishing, which merely holds back more
  than needed. It never re-enters (a recorded outcome is final, `INV-INT-029`;
  a retry claim moves FAILED or PARTIAL to RUNNING, inside the set), and a new
  operation never holds this payment's link. A held link stays active and
  marked, and the scheduled re-check retires it once the operation is done.
  The readers are unchanged.
- **The re-check's slot.** `recheckPendingDeletedPaymentLinks` claims its run
  before any call: it creates the `DELETED_PAYMENT_RECHECK` cursor row once (a
  lost unique race reads as "claimed elsewhere"), or moves
  `lastSuccessfulSyncAt` forward in one `updateMany` guarded on it being six
  hours old. So the cron and every webhook's kick, which run the cycle without
  single-flight, spend the cap once per interval.

Reconciled against the last ten merges touching `src/lib/xero-inbound`
(#4543, #4555, #4539, #4437, #4443, #4339, #4341, #4228, #4289, #4231). None
writes a `PAYMENT` link's `active` flag or reads one this retire changes.

## Voided bank-transfer refund note follow-up (#4162)

`followUpVoidedBankRefundNote` (`src/lib/bank-refund-void-follow-up.ts`, owner
decision 17 Oct 2026, `INV-ADDPAY-042`) undoes a bank refund whose Xero credit
note was voided: it takes the amount out of the payment's transactions
(`unwindLocalRefundAllocation`), reverses the hand-back's `BANK_REFUND` line,
recomputes the refunded total (`reconcilePaymentAggregates`) and raises one open
follow-up hand-back, in one commit. That is settlement money and an open
hand-back that every edit, acceptance, paid cancel and refund appeal reads
separately to size a refund, so it is a global-cohort writer (`INV-LOCK-001`).
Each voided note is its own short transaction, in this order (`INV-LOCK-002`):

1. `lock(1)`, the transaction's first lock;
2. the `Payment` row (`lockPaymentForRefundedTotal`) BEFORE anything about the
   payment is read - the #4217 order: every refunded-total writer without
   `lock(1)` (every Stripe refund recorder, a cancellation hand-back's
   completion, the rebuild) takes that row first;
3. the note re-classified under both (`classifyVoidedBankRefundNote`);
4. the claim: the follow-up's unique occurrence key
   (`bank-refund-void:<paymentId>:<creditNoteId>`, `createMany` with
   `skipDuplicates`), inserted before any money moves. A lost claim moves
   nothing;
5. the unwind's `PaymentTransaction` rows (re-taking the `Payment` row it
   holds), the reversal line, the rebuild (re-taking it again), the audit row.

A spare note writes only a marker on its link. The link row is taken last,
after the `Payment` row, with `FOR UPDATE NOWAIT`: a live or statusless inbound
link write, and #4161's heal, take the link before the `Payment` row. An
explicit void takes the `Payment` row first (#4200), the same order as this
follow-up. The follow-up
never waits on a link while holding the `Payment` row - a busy link raises
55P03, the transaction rolls back having written nothing, and the note is
tried again the next night. No new cycle against the #4217 order (`lock(1)`,
lodge, member, `Payment`, rows): the follow-up takes no lodge or member key,
and every row it touches comes after the `Payment` row.

Counterparts:

- **#4161's heal** runs first in the same 02:25 slot. It takes the link and the
  `Payment` row `NOWAIT`, so while a follow-up holds the `Payment` row it
  defers; a mirror still active is left for the next night ("awaiting heal").
- **The inbound recount** (`repairRefundedPaymentBusinessState`) takes no lock:
  its compare-and-set on the row as read loses to the follow-up's write and
  recounts (when it re-reads a note or lowers a bank-transfer total it takes the
  `Payment` row first, then that same claim, #4288, #5561), and its floor (`INV-ADDPAY-021`) never takes a bank-transfer total
  below the detail the follow-up left.
- **A refund-note create in flight** (`findBlockingRefundCreditNoteOperationId`)
  defers the note: that create's coverage is not known yet.
- **A second run** queues on `lock(1)` and re-classifies the note as handled;
  without the lock, the unique key would still refuse its insert.
- **The follow-up's completion** (`resolveManualRefundTask`) takes `lock(1)`,
  because the follow-up is a non-cancellation hand-back, then the `Payment`
  row through its allocation. The "already in Xero" answer reads Xero before
  that transaction opens, so no provider call runs under either lock. After
  the commit, and outside any lock, the hand-made note is read again
  (`reconcileHandMadeNoteAfterCompletion`, through the inbound
  `reconcileXeroCreditNote`), so a later void is caught.   A void that commits
  before the completion's link write is kept under the link's row lock and the
  answer is refused with a 409, rolling the completion back (#4288). An
  explicit void holds the Payment row (#4200), so that commit is visible to
  the answer's record read: this payment's own voided mirror is not "already
  recorded", and the 409 is the voided-while-recording refusal. Under the
  same locks the answer also reads, plainly, the credit-note creates naming the
  note, and refuses it when any is resolved by hand or not yet SUCCEEDED
  (#4321). A resolve of a row that already names its note takes none of these
  locks, so the condition is one it cannot flip: the route moves only
  FAILED/PARTIAL rows to resolved, and a SUCCEEDED row is never resolved. A
  resolve committing after the read therefore finds the answer already refused,
  never one note recording two refunds. Proven against real PostgreSQL with
  that resolve committing while the completion holds its locks
  (`own-live-refund-note-coverage.realdb.test.ts`). A resolve that RECORDS the
  officer's hand-made note on a row naming none (#4421) is a writer of the same
  fact, through the same link writer, so it takes `lock(1)` and then the
  `Payment` row: see "Resolve by hand records the refund note" below. No new
  advisory key.

**A person's pick** (`pickRefundForUnmatchedVoid`, owner decision 18 Oct 2026)
runs the very same undo (`undoUnderLocks`) for an unmatched note: the same
`lock(1)` and `Payment` row (`lockAndClassify`, the one place every writer here
takes them), the same rows. Its claim is the note-and-line key
(`bank-refund-void:<paymentId>:<creditNoteId>:<lineId>`), so a note that
recorded several refunds takes one pick per refund. Under the locks it
re-checks that the note is still unmatched and that the picked line is a live
`BANK_REFUND` hand-back line of THIS payment, that no live note of its own
task records even in part, no larger than what is left of the note's amount, and whose
refund the detail still holds (`resolvePickedUndo`). The pick that leaves
nothing to pick then writes the `picked` marker on the link row, last and
`NOWAIT`, as a spare's marker is written. `markUnmatchedBankRefundVoidAnswered` (a card
refund's record, nothing to pick) moves no money but joins the same cohort and
order, then writes its marker on the link row `NOWAIT`. Both are refused while
the follow-up is report-only. The nightly run classifies each note unlocked
first and takes the locks only for a spare or an undo, so handled and
unmatched notes never take `lock(1)`. One registered site,
`lockAndClassify#1`; the link row lock is in the row-lock inventory.

Proved by `bank-refund-void-follow-up.realdb.test.ts`: two runs; a concurrent
reconcile; the inbound recount forced to read, wait for the undo's commit and
resume - its claim lost, it recounts, and the total ends equal to the detail
(the `INV-ADDPAY-021` floor is what keeps it there); the heal deferring; a
create in flight; the link row held by another transaction (a spare defers
with no marker, an answer is refused as busy); a pick, two picks on one note
that recorded two refunds (both undone, then a third refused), and picks of
another payment's line, a reversed one, one larger than what is left or one
its own live note records in full or in part refused. The order is pinned by
`bank-refund-void-follow-up.test.ts`.

## Marking a voided card refund note spare (#6010)

`markSpareCardRefundVoidsOnPayment` (`src/lib/card-refund-void-scan.ts`,
`INV-ADDPAY-069`) is the nightly credit check's one write for card refunds whose
Xero credit note was voided. It marks the voided notes that live notes have
replaced, so they never hold back a later refund. It moves no money, but
"covers" is read from the refunded detail, the "Paid another way" closes and
every note on the payment, which global-cohort writers change, so it joins that
cohort (`INV-LOCK-001`). One short transaction per payment, in this order
(`INV-LOCK-002`):

1. `lock(1)`, the transaction's first lock;
2. the `Payment` row (`lockPaymentForRefundedTotal`), which every refunded-total
   writer without `lock(1)` takes first;
3. under both, in this order: a pending card refund reversal
   (`readPendingCardRefundReversalCents`), then the gap, the hold and the cover,
   then an officer's resolve on the payment within the last hour. Either of the
   first or the last marks nothing, for nothing takes a spare mark made here off again. The reversal's
   run does not take these locks and takes cover away when it lands, so it is
   looked for before the cover it would take. The resolve can still be withdrawn
   (`withdrawResolveRecordingRefundNote`, `withdrawResolvedInXeroMark`). One that
   records a note takes both locks, but the plain mark on a row that already
   names its note (`claimResolvedInXeroMark`) takes neither, and nor does taking
   it back. So a resolve is looked for after the cover it adds, and the cover is
   then read once more: a note is marked only if it is spare in both reads, so
   a resolve withdrawn between the first read and the look is seen too;
4. each spare note's link row, last and `FOR UPDATE NOWAIT`, through the bank
   follow-up's writer (`writeBankRefundVoidMarker`), which re-reads the link and
   writes only over the marker it was decided on.

The same transaction settles the "none needed" answers that no longer fit, most
often because an older release left them behind (`readOutlivedNoneNeeded`,
`src/lib/card-refund-void-cover.ts`; `settleOutlivedNoneNeeded`). One whose note
holds nothing, and to which no money can come back, becomes a spare; any other is
taken back so the officer is asked again. Only one that reads the same both times
is written, its link row last and `NOWAIT` too.

A busy link (55P03) rolls the payment back with nothing written, and the next
night tries again. Each payment is read unlocked first, so only one with a note
to mark takes `lock(1)`. No provider call, no lodge or member key, no new key.

**The doors take no new lock.** The enqueue, the note's run, the nightly check
and an officer's retry read the hold as they read coverage, with plain reads,
coverage first. A void that commits between the two is counted as covered and
also held: the door raises less than it could, and the next nightly check raises
the rest. The note's run reads the cover again after the hold, and if it moved
raises nothing and puts its row back to `PENDING` for the next run, which is not
a failure (`XeroRefundCreditNoteCoverMovedError`, thrown by `sizeCardRefundNote`
and `sizeCloseRefundNote`): an officer's
"I've already made one" adds cover and lifts the hold in one commit, and between
the two reads it would otherwise be billed twice. An answer that commits after
that last read leaves the run's amount right: it was sized without the held money.
A void that commits after both reads is the ordinary case of voiding a
note while another refund's is being made: the note being made was sized without
the voided one's money. The run re-reads at execution, so a row queued before the
void, or by an older release, is closed without a Xero call. A row from before
per-refund notes looks for the payment's one note instead of measuring cover; if
it finds none it reads the voided notes again and fails the run for a retry
rather than replace a note voided in between.

Proved by `card-refund-void-hold.realdb.test.ts` (sharing, spares, a busy link, a
refund committing while the marking waits for `lock(1)` alone and for the Payment
row alone, a resolve committing just before the cover is read, one
withdrawn just after (for a spare and for a "none needed" alike), a pending
reversal, retries, and a "none needed" an older release left whole) and
`card-refund-void-queued-note.realdb.test.ts` (a void landing while a queued note
runs). Registered site: `markSpareCardRefundVoidsOnPayment#1`.

## An officer's answer about a voided card refund note (#6010)

`answerVoidedCardRefundNote` (`src/lib/card-refund-void-answer.ts`,
`INV-ADDPAY-069`) records one of three answers about a card refund whose Xero
credit note was voided or retired: make a new note, I've already made one, or
none is needed. It moves no money. It joins the global cohort (`INV-LOCK-001`)
because what the note holds back is read from the refunded detail, the "Paid
another way" closes and every note on the payment, and because a hand-made note
may be recorded once only, on any payment. One transaction, in this order
(`INV-LOCK-002`):

1. `lock(1)`, the transaction's first lock;
2. the `Payment` row (`lockPaymentForRefundedTotal`);
3. under both, the gap and the hold again. The answer is refused (409) when the
   note is already answered, holds nothing, or holds another amount than the
   officer was shown. An answer about a card refund is refused too while an
   earlier "none needed" on the payment has been overtaken and must be
   asked about again (`readOutlivedNoneNeeded`): the nightly run settles that.
   So is one that rests on a fresh resolve (below), and one on a payment whose
   failed refund's reversal was resolved without saying whether its invoice was
   made (`readUnstatedReversalRowIds`, `INV-INT-054`);
4. the link rows of every voided note on the payment, in id order, last and
   `FOR UPDATE NOWAIT` (`lockVoidedNoteLinks`);
5. the trim of any "none needed" note that shares the answered note's money (the
   card refunds, or one close) to what it still holds, then the marker on
   the voided link (`writeBankRefundVoidMarker`), written only over the state it
   was decided on. **It is the once-only claim**: a second
   press or a second officer waits at step 1, then finds the marker at step 3
   and gets a 409 with nothing queued;
6. the caps on the other notes, then the new note's outbox row or the link to
   the officer's own note, then the same trim again, then the
   audit row, all in the same transaction.

**A fresh resolve.** An officer's resolve on the payment can still be withdrawn
for a while after it is made, and neither the resolve nor the withdrawal takes
these locks. So one made within the last hour (`resolvedJustNow`) refuses the
answer, and rolls back anything it wrote, in two places: after step 3, where
another note covers part of what is refunded and "none needed" would be about
less than the note could hold, or either other answer would cap another note
below what that one could; and after each trim that cut anything, since a trim
is for good. Were the resolve withdrawn, the money left out would be raised with
nobody asked. An answer that leaves nothing out rests on no resolve and is taken.
Stated limit: a resolve withdrawn in the moment between the answer's own read
and the look that follows it is not seen.

A busy link (55P03) rolls the whole answer back, and the officer is asked to try
again in a minute. An outbox row this transaction did not write itself, or one
for another amount, rolls it back too: neither is the note the officer asked
for. At step 3, "none needed" about a card refund is refused while a card refund
on the payment that failed is still being put right and another note covers part
of what was refunded, and so is
either other answer there when it would cap another unanswered note below what
that note could hold: the amounts held can still change. Xero is
read before the transaction and after it, never inside
(`verifyHandMadeRefundNote`, `reconcileHandMadeNoteAfterRecording`). No lodge or
member key, no new key.

**A refund that fails later settles "none needed" answers too.**
`settleNoneNeededAfterFailure` (`src/lib/card-refund-void-settle.ts`) trims each
one, or takes it back so the officer is asked again. Both recorders of a failed
card refund call it, under the Payment row, and it takes link rows only, always
`NOWAIT`, so it never waits for a writer that holds one while waiting for the
Payment row:

- `keepFailedLaterCardRefundsOwed` (#4104), as its last step. It never waits for
  `lock(1)`, though it may hold it from a try that succeeded (#5535);
- `recordOrganiserChildRefundStatus` (#3653), under `lock(1)`, after the refund
  is taken back out and before its debt is reopened.

A busy link rolls that recording back; Stripe's resend or the next cron run
records it.

**So does an officer who names a reversal invoice.** `askAgainForReturnedMoney`,
in the same module, runs inside `claimResolveSayingReversal#1`
([below](#resolve-by-hand-says-whether-a-reversal-invoice-was-made-alp-1102)),
under `lock(1)` and the Payment row, link rows last and `NOWAIT`.

Proved by `card-refund-void-answer.realdb.test.ts`: two officers at once, the
same press twice, a new refund and a failure each committing while the answer
waits for `lock(1)` alone and for the Payment row alone, a reversal and a failed
replacement note each resolved by hand within the hour, an answer committing
between a run's two reads (a card note and a close's), a busy link on both paths,
and the sharing in dollar amounts; and by
`organiser-child-refund.realdb.test.ts` for a joiner's refund.
Registered site: `answerVoidedCardRefundNote#1`.

## Resolve by hand records the refund note: `lock(1)`, then the Payment row (#4421)

`claimResolveRecordingRefundNote` (`src/lib/xero-resolve-refund-note.ts`, owner
decision 26 Oct 2026, `INV-INT-028`) is the one writer behind "Resolve by hand"
on a FAILED payment refund-note create that names no note of its own: it writes
the officer's mark, the id and number of the Xero credit note the officer made,
and the payment's tracked per-refund `REFUND_CREDIT_NOTE` link for it. Which
note records which refund is the fact the #4162 hand-made answer
(`recordHandMadeRefundNoteLink`, inside `resolveManualRefundTask`) also writes,
for any payment, through the same link writer (`writeHandMadeRefundNoteLink`),
so the two must exclude each other: both read "does any create row or link here
record this note?" and then record it, and two such writers interleaved would
each read "no" and one $200 note would record $400 of refunds. No per-payment
row covers the race (the two refunds can sit on different payments) and a
per-note key would be a new advisory key, so the writer joins the global cohort
(`INV-LOCK-001`): the completion already holds `lock(1)` for its whole
transaction for a follow-up, a non-cancellation hand-back.

The order is the #4162 follow-up's, all in one short transaction:

1. the Xero check (`verifyHandMadeRefundNote`) runs BEFORE the transaction
   opens, so no provider call is held under a lock;
2. `lock(1)`, the transaction's first lock;
3. the `Payment` row (`lockPaymentForRefundedTotal`) BEFORE anything about the
   payment is read - the #4217 order every refunded-total writer keeps;
4. the row re-read: still a refund-note create naming no note, unresolved,
   FAILED, its amount still the note's;
5. no run already raised the row's note, at any time
   (`findSupersedingRefundNoteRun`: its retry, or a create on the payment with
   the same correlation key, SUCCEEDED or PARTIAL) - asked first, as the most
   specific answer;
6. no retry of the row ran since the route read it (`findRetryRunningOrSince`:
   RUNNING, or started or completed at or after the read). A FAILED refund
   note's retry runs on its own REQUEUE row and never claims the original, so
   one that started and finished while the route checked Xero and waited for
   the lock would otherwise raise its own note beside the officer's, and the
   post-commit `findRetryOverlappingMark` cannot see it (not RUNNING, started
   after the read). Clock skew between the route's and the drain's instances
   is the one window left. The mark's instant is taken here, after the lock;
7. no live copy of it is queued (`findQueuedLiveCopy`, re-asked here because a self-heal can queue
   one between the route's check and the claim; a fresh note under a
   different key is not a copy and is the claim's stated limit);
8. the note's records read, one read after the other on the transaction
   (#1357): any other credit-note create row
   (`creditNoteCreateRowsRecordingWhere`, the spelling the answer's guard uses)
   or any `XeroObjectLink`, except the link this row wrote and a withdrawal
   retired - either refuses with a 409, and the transaction rolls back having
   written nothing;
9. the status-guarded claim (`updateMany`: FAILED, `manuallyResolvedAt` null,
   `xeroObjectId` null) writing the mark and the note together. A lost claim
   writes nothing and the route answers as for any lost resolve;
10. the link row last, through the link funnel (`writeHandMadeRefundNoteLink`),
   which keeps a void or newer reading that committed first under the link's
   row lock (#4288) and then refuses, rolling the claim back. An explicit void
   takes the Payment row before the link (#4200). A live inbound link write
   takes the link first, and #4161's heal takes the link then the Payment row
   `NOWAIT`, so taking the link after the Payment row adds no cycle.

Of a resolve and an answer offering the same note, whichever takes `lock(1)`
second reads the first's commit and refuses; a second resolve offering it
queues the same way. After the commit the route's existing running-retry check
runs (`findRetryOverlappingMark`); a mark it withdraws
(`withdrawResolveRecordingRefundNote`) takes the note and the link with it, in
the claim's own order - `lock(1)`, the `Payment` row, the row's `updateMany`
guarded on that mark and that note, the link retired last - audited. A
withdrawal that throws (its 30 s transaction waits on `lock(1)` and the Payment
row) leaves the mark and the live link while the retry may raise its own note,
so the route raises a `refund-ledger-divergence` alert naming the operation and
the note, audits it and tells the officer. Then the note is read
from Xero once more, outside any lock (`reconcileHandMadeNoteAfterRecording`).
Every other resolve - a row naming its note, a refund request's note, any other
entity - takes no lock, as before. Two registered sites,
`claimResolveRecordingRefundNote#1` and `withdrawResolveRecordingRefundNote#1`;
no new row-lock site (the Payment row and link row are taken by their existing
helpers). Proven against real PostgreSQL by
`resolve-records-refund-note.realdb.test.ts`: both orders in sequence, each
writer held inside its transaction past its check while the other is shown
queued on the advisory lock, ending with one record of the note; and the void
path - the inbound void of the recorded note retires its link, coverage drops to
$0 and the nightly follow-up undoes the refund and asks once.

**The note behind a member's credit (ALP-1198, `INV-INT-028`, `INV-INT-058`).** A
FAILED create whose note backs account credit asks for that note's number at
Resolve too: an officer's grant, an edit's or a cancellation's credit, and the
remainder note an applied credit is split off to. `recordMemberCreditNote`
(`src/lib/xero-resolve-member-credit-note.ts`) checks the note in Xero first,
outside any transaction. Then, in one: `lock(1)`; the credit owner's
member-credit key (`lockMemberCreditLedger`), which the credit allocator reads
and mints under; the Payment row where the record has one; the row re-read; a
retry running or since the read, a queued live copy, a note already on record
for this credit and a note any other row, link or credit records, each refused
with a 409 that writes nothing; the status-guarded claim (FAILED, no note); the
credit's stamp; and the link last, through the link funnel. A row resolved
before the app asked for the number may still be given one, and keeps the mark
it has. The withdrawal (`withdrawMemberCreditNote`) takes the mark, the note, the
stamp and the link back in the same order. No provider call is held under a
lock, and there is no new advisory key. Registered site
`lockMemberCreditNoteRecord#1`, the one helper both take their locks through.
Proven against real PostgreSQL by `xero-unanswered-answers.realdb.test.ts`.

**The booking invoice an officer names (ALP-1198, `INV-INT-058`).** Resolve on a
booking invoice Xero never answered for checks the invoice in Xero first, outside
any transaction. `nameInvoiceOnRow` (`src/lib/xero-resolve-booking-invoice.ts`)
then takes `lock(1)`, then the Payment row, and re-reads the row, a retry running
or since the read, the payment's invoice and whether anything else here records
that invoice. Each refuses with a 409 that writes nothing. The guarded claim
(id, status, `updatedAt`, not resolved) writes the invoice on the row and nothing
else: the row's own Retry is queued after the commit, and its worker writes the
link as it does for any booking invoice. Its counterpart is the mark-paid door
(`settleBookingPaymentInTransaction`), which holds the same `lock(1)`: whichever commits
first is seen by the other. `nameInvoiceOnRow` refuses a booking paid another way,
and `assertNoXeroInvoiceEvidence` refuses to mark a booking paid, or to reverse
that, while an invoice is named and not linked. No new advisory key. Registered
site `nameInvoiceOnRow#1`. The worker's save of that link
(`persistPrimaryInvoiceLink`) takes `lock(1)` before the Payment row too, for a
named invoice only. A cancel and the hold's expiry read "no invoice, so no
clearing note" under that key, and could otherwise commit from that read after
the link was saved, leaving a live invoice nobody was told of. Now the cancel
commits first and the save records the booking as cancelled, which raises the
treasurer's task, or it waits and clears the linked invoice. Registered site
`persistPrimaryInvoiceLink#1`. The tasks that save owes finance (the booking was
cancelled, or the invoice holds money beyond the card payment) are written in the
same transaction, so a task that fails takes the link back with it and Retry does
both again. A change's extra invoice takes its mark and its link in the transaction
the extra invoice's own keys guard (`markSupplementaryInvoiceAttempt`), under
`lock(1)` first where it names an invoice. So two officers giving one number at the
same moment, one for a booking and one for a change, are kept apart: the later is
refused. Proven by `xero-held-documents-both-answers.realdb.test.ts` and
`xero-unanswered-answers.realdb.test.ts`.

**A historical card refund the app never noted (#5269).** The same order
records a credit note the treasurer has already raised in Xero for a card
refund made before the app raised one itself
(`recordHistoricalCardRefundNote`, in
`xero-booking-repair-historical-card-refund-record.ts`). The Xero check
(`verifyHandMadeRefundNote`, the note's amount at most the gap still to
record) runs before the transaction. Inside it: `lock(1)` first, then the
Payment row (`lockPaymentForRefundedTotal`), then the gap re-read. A note
larger than what is left, a create row or a link that already records that
note, or this payment's own link retired because Xero did not hold it, throws
and writes nothing. A gap that has closed, an action key whose figures have
changed, or a refund note that can still be sent or retried, found on that
re-read, writes nothing. The last of those says so, and names the operation
on the next dry run. The write is a succeeded, manually resolved
refund-note row and the link (`writeHandMadeRefundNoteLink`). A Xero lock
date cannot block it: nothing is created in Xero. After the commit the note
is read once more (`reconcileHandMadeNoteAfterRecording`), outside any lock.
No new advisory key. Registered site `recordHistoricalCardRefundNote#1`,
beside `claimResolveRecordingRefundNote#1`.

**The create's own late answer (#4426).** The create whose row this resolve
records can still be waiting on Xero: a create stalled past the stale
threshold, an officer pressed Mark failed, then Resolve by hand. Its Xero call
holds no lock, as before. When Xero answers, `recordCreatedRefundNote`
(`xero-refund-note-record.ts`) records the note in one short transaction, in
the claim's own order: the `Payment` row (`lockPaymentForRefundedTotal`; for
every note since #4656 - before it, only a canonical note's pointer UPDATE
took it), then the operation row, a status-guarded `updateMany` refusing a
row whose resolve recorded a note (`manuallyResolvedAt` and `xeroObjectId`
both set), which is the claim and the write of the row's note in one
statement, then (#4656) the freshness reads (`assertFreshRefundNoteFromCreate`:
no other create row records the note), the pointer when the note takes it,
and the link through the funnel. Classified under
`INV-LOCK-001`: no global cohort and no advisory key. The create moves no
settlement money and no booking status in this transaction, and the one fact
it shares with the resolve - which note this row records - lives on the
operation row, so that row's lock decides it: whichever commits second reads
the first. A resolve that commits first leaves the create's `updateMany`
matching nothing; the create throws inside its transaction, rolling back its
pointer, records nothing, and then - outside any transaction, logging the note
first - writes one audit row and raises #4374's alert (or, when the late note
is the one the resolve recorded, only logs it) and returns without settling
or completing. A create that commits first leaves the row naming its note, so
the resolve's re-read under its locks no longer asks a number and its claim is
lost: the route answers as for a lost resolve. The resolve queues on the
`Payment` row behind the create's record (before #4656, a note taking no
pointer let the resolve pass its reads and queue on the operation row
instead). Both take the `Payment` row before the operation row and the link
after it, so they never wait on each other in a cycle; before #4426 the create
wrote the link before the row, the reverse of a completion (row, then link). A plain
resolve records no note, so the create's claim still wins over it and the
completion's #4374 alert follows. No new advisory key, registered site or
row-lock site. Proven against real PostgreSQL by
`xero-late-refund-note-after-resolve.realdb.test.ts`: the outbox's create held
inside its Xero call while Mark failed and the resolve's claim run, then
answered; and the create's record held open at its link write while the
resolve's claim runs, shown queued (`pg_blocking_pids`) on the `Payment` row
for a canonical note and a per-refund note alike, and lost either way.

**Two records of one note, and a long holder of the Payment row (#4656).** The
freshness check (`INV-ADDPAY-041`) ran before the record's transaction, under
no lock, so two creates Xero answered with the same note (a stalled run and a
retry sending the same key) could both pass it before either committed, and
for a note taking no pointer the two records shared no lock at all. Now the
check runs inside, after the Payment row and the claim: the second record
queues on the Payment row, reads the first's commit and is refused, rolling
back and failing its own row as the check always has. Classified under
`INV-LOCK-001` as before: no global cohort and no advisory key - the fact the
two records share (which create row records the note) is settled under the
Payment row every writer of that fact takes, the resolve's claim included
(`lock(1)`, then the same row). Order under `INV-LOCK-002`: Payment, then the
operation row, then the link, unchanged for every counterpart (the resolve,
its withdrawal, the #4161 heal's `NOWAIT`, the enqueue's existing-note
branch). The record's budget is `PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`
(`maxWait` 10s, `timeout` 30s), not Prisma's 5s: the bank-void follow-up
(`followUpVoidedBankRefundNote`, `{ timeout: 30_000 }`) holds the row in a 30s
transaction. A record that still cannot get its locks in time (P2028, P2034 or
40P01, 55P03) committed nothing; the create then neither settles nor fails its
row, which stays RUNNING under its claim (or FAILED, if Mark failed reached it
first), the note is traced (`traceUnrecordedLateNote`: logged, one `xero` audit
row, #4374's alert once, all saying resolve by hand with its number, never
retry), and the create throws `RefundNoteNotRecordedError`, which no caller
counts a success (a queued retry fails its REQUEUE row naming the note), and
whose message never calls a note the row already records unrecorded. #4688:
before the trace, a row-only, status-guarded write stamps the row, which then
holds the payment's later refund notes until Resolve by hand (above, "One
refund credit note in flight per payment"). A
transaction that committed but answered P2028 is found by the trace's re-read
on this run's claim and finishes as recorded. No new advisory key, registered site or row-lock site
(the Payment row is the existing helper's statement). Proven against real
PostgreSQL by `xero-refund-note-record-gaps.realdb.test.ts`: two records of
one per-refund note, the first held at its link write, the second shown queued
on the `Payment` row and refused; a record behind a Payment row held 7s
recording; and one behind a row held past 30s leaving its row RUNNING, nothing
recorded, one audit row and one alert.


## Resolve by hand says whether a reversal invoice was made (ALP-1102)

`claimResolveSayingReversal` (`src/lib/xero-resolve-reversal-invoice.ts`,
`INV-INT-054`) is the one writer behind "Resolve by hand" on a failed card
refund's reversal invoice. Linking the invoice takes the failed refund's credit
note off the payment's cover. An officer's answer about a voided note, a "Paid
another way" close and the nightly check's marking of a spare note size from that
cover under `lock(1)`, and the invoice may be recorded once only, on any payment.
So it joins the global cohort (`INV-LOCK-001`). A refund-note enqueue sizes from
it too, without `lock(1)`: it reads the cover before the hold, and the claim
links the invoice and asks about the voided notes in one commit, so an enqueue
never sees the money uncovered but not held. The Xero check runs before the transaction. Then
one transaction, in this order (`INV-LOCK-002`):

1. `lock(1)`, the transaction's first lock;
2. the `Payment` row (`lockPaymentForRefundedTotal`);
3. under both, the operation row again. (`updatedAt` also covers the check of an
   invoice the row names, below, which was read before the transaction.) Any change to it since the route read it
   (`updatedAt`) refuses with a 409: a reversal's Retry runs on this same row and
   may have made the invoice, and another officer's answer writes it. A queued
   retry running or run since the read refuses too (`findRetryRunningOrSince`).
   Then what the close has on record is read again
   (`readReversalStandingByClose`), by the same rule the route went by
   (`reversalAsk`), as a link can land without this row changing: a live reversal
   refuses, a "none was made" beside a voided one refuses, and so does any answer
   on a SUCCEEDED row with none on record;
4. for a number, every record the invoice could already be under: a link, another
   outbound operation, a payment, a payment transaction or a subscription;
5. the claim (`updateMany` guarded on the status, `updatedAt` and mark just
   read). The worker claims the row without `lock(1)`, so this guard, not the
   lock, decides between them. A lost claim writes nothing. A replacement on a
   SUCCEEDED row (below) makes this write too: its status, invoice and mark stay
   as they are, but its `updatedAt` moves, so of two officers the second loses;
6. for a number, what the app could raise by itself, read before the link, then
   the invoice's link through the link funnel, then the money it uncovered asked
   about on the payment's voided notes, their link rows in id order, last and
   `FOR UPDATE NOWAIT` (`lockVoidedNoteLinks`).

A busy link (55P03) rolls the whole answer back and the officer is asked to try
again in a minute. An answer about a voided note that commits first is asked
about again by step 6; one that waits behind finds another amount held than the
officer was shown, and is refused. After the commit the invoice is read once
more, outside any lock, so a void that landed since the check retires its link.
"None was made" stops at step 5: it changes no cover. No provider call in the
transaction, no lodge or member key, no new key.

A row may name an invoice Xero made that the app could not record
(`INV-INT-055`). "None was made", or another number, is then taken only if Xero
shows that invoice voided or deleted, read before the transaction, or if it is on
record as another failed refund's reversal, read under both locks in step 3. A
name that lands after the read moves `updatedAt`, so the claim refuses.

Proved by `card-refund-void-hand-resolved-reversal.realdb.test.ts`: the two
answers at once, a Retry and another writer each committing at both sides of the
claim's read, an answer about the voided note waiting behind, a refund landing
while the claim waits for the Payment row alone, a busy link, and a void between
the check and the record. Registered site: `claimResolveSayingReversal#1`.

**A reversal voided in Xero and made again (ALP-1160).** Once every reversal
invoice on record for the close is voided or deleted, the same claim takes the
number of the one made in its place, on a FAILED, PARTIAL or SUCCEEDED row. No
new lock, key or site: the steps are the ones above. It goes by the status each
link recorded, never by `active`, which `upsertXeroObjectLink` can turn back on;
a link with no status is live. A void the app has not heard of is therefore a
live reversal, and refuses. The first claim to commit leaves a live link, which
refuses the next at step 3.

No run follows a replacement. A FAILED or PARTIAL row is marked resolved in the
same write, and every way back to the queue (Retry, Requeue, Retry all, the
claim of a PENDING row, the stale reset) refuses a resolved or a SUCCEEDED row.
A run already out reads the close's links again after its record and before its
receipt (`reversalRecordedByHand`), and stops, writing nothing, if an officer
recorded an invoice there. That read takes no lock. The answer rests on the row
not being RUNNING, so such a run is one that stalled past the stale reset or
"Mark failed". An officer's answer can still commit after that read, or after the
run read the first invoice as voided. The run then pays nothing, or tries to pay
the invoice it holds, its own, which Xero refuses once it is voided. Neither that
failure nor its skip lands on the row the answer resolved, nor the skip on a
finished row (`keepResolvedByHand`), and nobody is asked to finish that receipt.
Where the officer resolved the row with no number, as its own invoice is live,
they are told of a receipt that then fails (`replacedByHand`). A receipt that
landed before the officer voided its invoice lands nowhere either. The outcome's
own transaction takes the operation row `FOR UPDATE`, one read before its guarded
write takes it, and reads the links under it (`keepIfReplacedByHand`). The
officer's answer writes that row too: it has committed and is seen, so the row
keeps the replacement, or it finds the row changed and is refused, and they
answer again. It reads the links without locking them, so it adds no key and no
order: `Payment`, operation row, links. The statement is in the row-lock
inventory. A plain resolve is still overwritten by
that success, with a warning.

A late read of the first invoice can turn its link's `active` on again, but not
change its recorded status, so cover still counts one reversal
(`liveCardRefundReversalCents`). The inbound recount's "raised" figure takes the
largest link once for each close, as a reversal made again answered one failure.

Proved by `card-refund-void-replaced-reversal.realdb.test.ts`: the dollar amounts
in each order of refund, void and answer, two officers at once, a live link
landing after the route's read, a late read of the first invoice, and a run still
out on a finished and on a failed row; and, for the recount, by
`xero-recount-failed-later-refund.realdb.test.ts`.

**The app's own run, back late.** "Mark failed" and the stale reset both keep a
stalled run's `startedAt`, so its invoice can arrive after an officer resolved
the row. `recordCreatedReversalInvoice` (`src/lib/xero-reversal-invoice-record.ts`)
records it as soon as Xero answers, before its receipt, in a short transaction
of its own: the `Payment` row (`lockPaymentForRefundedTotal`), the close's
reversal links, a guarded `updateMany` on the operation row
(`manuallyResolvedAt: null`), then the link. It takes no `lock(1)`, as no other
outbox record does: the claim above takes the same `Payment` row, so one commits
before the other reads. If the run is first, the claim finds the link and
refuses. If the officer is first, the run links nothing. Where they had given a
number, that invoice stands and the run's is reported to officers. If every one
on record was voided since, the report says how to record the run's in its place. Where they had
said none was made, that answer is taken back in the same write, so the row is
listed again, counted as pending, and asks for the number. An invoice already on
record for another failed refund fails the record: one invoice reverses one
refund. On one payment its row orders the two; on two payments nothing does, so
a claim and a record that commit at the same instant could both take it.

**If that transaction fails,** the row is made to name the invoice
(`REVERSAL_INVOICE_UNRECORDED`, `INV-INT-055`), and any "none was made" taken
back, by one write guarded on the row's `updatedAt`, with no other lock, before
the officers are told. On a row nobody resolved the same write sets it FAILED and
completed, so officers can answer at once, and clears `startedAt` when another
run holds the row: that run's later failure, part-success or give-back then
matches nothing (`outcomeWriteGuard`), unless that run records its invoice first. A write that loses to an officer's answer reads the row and
the close's links again at once. A look that fails does so after a pause of one
second, since a refused connection fails at once. Three looks at most, so at most
two pauses, outside any transaction. If none could say how the row stands, the
officers are told, then the row is looked at once more, by the same read and
guarded write. An invoice on record after all goes on to its receipt, and nobody
is told a second time. If the first report could not read the row it told nobody,
so what the last look finds is reported instead. If the worker's own failure write then throws, the outbox
gets the original error, so its write keeps the code and the invoice. Either
answer carries the `updatedAt` the officer's page showed, so one given without
seeing that name is refused.

**A run that records its invoice clears any name on the row,** read again under
that write's lock, since a look takes no other. If the row was FAILED, the same
transaction stamps it with the recording run's `startedAt`. That run's failed
receipt then lands as PARTIAL, for Retry to finish, and the late failure of the
run that wrote the name matches nothing, so the name does not come back.

**A write that takes a different name off the row** (Xero had forgotten the key
and made two) reports the invoice that name was for, after the commit, unless it
is another failed refund's reversal. That goes for a record and for a write that
puts this run's invoice in its place. Its alert has a key of its own, as the one
sent when it was named is once-ever. A run whose own invoice is another refund's
never takes this refund's name off: it writes that name again, under no run's
claim, and reports only its own.

**Before every receipt,** a Retry's too, the worker reads the invoice from Xero
again, outside any transaction (`reversalVoidedBeforeReceipt`). A row naming it
had told the officers they may void it, and Xero sends no later change for a void
made before the link. One found voided takes no receipt, and the officers are
told to record any other they made in its place. One that cannot be read goes on:
Xero refuses a receipt on a voided invoice, and Retry reads it again. A link
already retired with no receipt, by Xero's notice or a run that stopped, is
reported by the Retry that finds it. A resolved row takes no Retry, so resolving
one whose invoice has no receipt makes the same check first, and tells the
officers of an invoice it could not read (`rereadTellingOfficers`).

**A run that finds another reversal on record** for its close links nothing and
then ends its own row as FAILED, saying that Retry finishes it, unless that one
was voided. That write, and
any other late failure of a run, keeps off a resolved row (`keepResolvedByHand`,
in the worker's write and the outbox's), so it cannot erase the officer's answer.

**Retry stays off a row that names an invoice**, twice: the reading before the
claim (`getXeroOperationRetryMeta`), and the guard of the write that queues the
row (`NOT_AN_UNRECORDED_REVERSAL_INVOICE`), for a name that lands between the two.
A queued retry that meets one closes CANCELLED.

**Stated limits.**

- A crash after the stand-down commits and before the trace: the row names the
  invoice, but no alert or audit row is written. Where the close already had
  another reversal, the row names nothing, so the only report of the second
  invoice is lost. So is the report of a different name taken off the row, after
  a crash there or a commit whose answer was lost: only the first alert is left.
- A crash after Xero answers and before the record: nothing says the invoice
  exists, and the row stays RUNNING until it is reset. A Retry then sends the
  same key, which returns the same invoice while Xero still honours it.
- The database away for every look, the last one after the alert too: no code is
  stored, unless the worker's own failure write, or the outbox's, lands just after
  (their error carries the code and the name). Otherwise Retry stays open on that
  row. If an officer had resolved the row, a "none was made" stands though Xero
  holds the invoice, because the worker's own write keeps off a resolved row: only
  the alert, or the log if the alert fails too, says so. The same holds if an
  officer's "none was made" lands between the last look's read and its write. The
  officers are alerted, and can still record the invoice's number.
- The same, where the record had committed and only its answer was lost, or
  another run records the invoice in between: that late failure write names an
  invoice that is on record. Retry is then off, and Resolve refuses the invoice's
  number as already on record, so the app never makes its Stripe receipt, unless
  that other run finishes its own. The officer does not void the invoice. If Xero shows it unpaid, they
  record its payment into the club's Stripe account there. Then they press Resolve,
  which asks for no number once the invoice is on record.
- Three runs of one row: one names the invoice, the second records it and stops
  before its receipt, and the third's receipt fails. The third's part-success is
  refused, and its audit row says the app did not record the invoice on the
  operation, though the payment has it. The row stays FAILED, and Retry finishes
  it.

Proved in the same suite, "the app's own stalled run comes back with an invoice
after the officer resolved the row" and the tests of the unrecorded name.

## Refund-note link writes racing a void (#4195, #4223)

A refund note's mirror goes inactive when the inbound sync records it VOIDED
or DELETED (`INV-ADDPAY-041`): the payment's own notes (`REFUND_CREDIT_NOTE`,
its one canonical note among them) and a refund request's own note
(`REFUND_REQUEST_CREDIT_NOTE`, `INV-PAY-118`). A retry, completion or repair
that read the note as live before that void committed would otherwise write
the link back active. On the canonical role the retry's write fell back to the
note itself once the void had released the pointer, so it re-armed the mirror
(#4223, reproduced on a real database).

So every refund-note link write, either role, starts in
`keepStoredRefundNoteVoid` (`xero-refund-note-status.ts`, called from the link
normaliser in `upsertXeroObjectLink`): it first ensures an inactive row with
only the five natural-key fields (`createMany`, `skipDuplicates: true`), then
locks that row (`SELECT 1 … FOR UPDATE`, the #4161 heal's statement). The
unique key serialises concurrent first insertions: if the mirror was missing,
a competing inbound insert must commit or roll back before the status read.
An existing row is untouched by the reservation. The reservation, lock, read
and final link write share the caller's transaction; failure rolls them all
back, so no identity-only placeholder commits alone. Every write then re-reads
the row through Prisma under that lock and applies `judgeRefundNoteWrite`. A
write that names no Xero status keeps a stored VOIDED/DELETED: the link stays
inactive, the status and incoming metadata merge over the stored figures and
provenance, and no sibling is retired for it. A pointer naming it is released
if its Payment row is available without waiting; otherwise the inactive mirror
commits and the #4161 heal can release the pointer later. A write that names a
live status it read from Xero before the void committed (#4288: the inbound
reconcile, the Stripe status recorder, a hand-made note answer) keeps the
stored status, stamp and figures the same way; the canonical rule (active flag,
sibling retirement) still applies. Between two live readings, the one whose Xero
`UpdatedDateUTC` is older than the stored one's keeps the stored snapshot. A
write that names VOIDED/DELETED is applied. The ordering reads only the row
this lock already holds, so it adds no lock.

It writes no money column, no booking status and calls no provider; under
`INV-LOCK-001` it joins no advisory cohort and takes no advisory key, so
`INV-LOCK-003`'s Tier-2 registry has no entry for it, and its row lock is in
the advisory-lock guard's row-lock inventory. Where a caller holds an advisory
key (an enqueue inside a group cancel), the row lock comes after it, as the
protocol requires.

For existing-note adoption (#5310, ALP-917), the Payment row serialises the
eligibility check and pointer write with an explicit void. Four writers adopt
this way: the create builder's existing-note branch, the inbound sync, the
outbox enqueue's "already linked" branch and the booking repair's field
backfill (`adoptExistingRefundNote`; the enqueue given a caller's transaction
uses `adoptExistingRefundNoteUnderRow` on it, the same row and strength its
plain update took). If the void commits first, adoption sees the stored void
and writes nothing. If adoption commits first, the void clears the pointer.
Neither order relies on a later statusless link write acquiring Payment with
`SKIP LOCKED`. Under the row each writer also re-reads the pointer it decided
on (`expectedPointer`): if another writer recorded a different note meanwhile
(`recordCreatedRefundNote`), nothing is written, so an older live note never
overwrites a newer one. A pointer released to null meanwhile does not stop the
adoption; the eligibility check under the row still judges the note. No
advisory key is added (`INV-LOCK-001`), the Payment then link order is kept
(`INV-LOCK-002`), and the Tier-2 registry and row-lock inventory are unchanged
(`INV-LOCK-003`). `xero-refund-repair-lost-claim-void.realdb.test.ts` races
all four, and the enqueue in a caller's transaction, against a void in
both orders and against a newer note recorded while each waits. The lock
guard's census pins every literal write that can set the pointer to a note
(not a value built in a variable or spread in) to a reviewed list.

**Lock order.** Inside the link write, for every write except an explicit
void: the link's own row, then any active sibling note the single-canonical
rule retires. An explicit void of a payment's refund credit note (the caller
names VOIDED or DELETED) takes the Payment row first, then its own link
(#4200, `INV-LOCK-002`), the order the create's record and the enqueue's
existing-note branch already use. It never waits on Payment while it holds
the link. No new advisory key (`INV-LOCK-001`); the Payment statement is the
existing helper, so `INV-LOCK-003`'s registry is unchanged. A write keeping a stored
void (status-less, or an older live reading, #4288) still takes its own link first, then tries its Payment row with
`FOR NO KEY UPDATE SKIP LOCKED` before conditionally releasing the pointer;
it never waits on Payment. A Payment row the caller already holds is returned
and its pointer can be released in that transaction. Before #4223
the canonical branch retired siblings before it wrote its own row; the own-row lock now comes before any sibling on
every write, status or not, so two writers of one note always take the pair in
the same order. (A mixed order, the retry's own row first and an inbound live
write's siblings first, could deadlock two writers of one note that both
retire an active sibling.) The lock protects the same natural-key row the
final write updates. Two writers of two different notes on one
payment that each retire the other can still take that pair in opposite
orders; that needs two notes both acting as the payment's one note at once,
predates #4223, and is not changed here.

Counterparts:

- **The inbound explicit void** takes the Payment row, then its link. A
  create's record that already holds the Payment row makes the void wait
  there; the create then takes the link, which the void does not hold yet.
  Proved against real PostgreSQL by
  `xero-refund-note-void-lock-order.realdb.test.ts`: the create holds the
  Payment row, the void waits on that row and holds no link lock, the create
  then locks the voided note's link, and both commit with the mirror inactive
  and the pointer clear.
- **The nightly heal (#4161)** takes the link row and the Payment row
  `NOWAIT`, then calls the same write, whose own-row lock it already holds. It
  never waits, so it is never one side of a cycle. A void that already holds
  the Payment row defers it.
- **The Payment-first writers** (the create's record, the enqueue's
  existing-note branch, see "Refund-note link heal (#4161)" above, and since
  #4279 a refund-note repair's completion that adopts its note, and since
  ALP-923 the #2901 Stripe link repair's apply) take the Payment row, then
  the link write, the same order as an explicit void. A kept
  void must never wait back on their
  Payment row. A statusless retry holds the link while it keeps a stored void.
  A writer that already holds the Payment row and then takes that link waits
  for it. If the retry then waited on the Payment row, the two would deadlock
  (40P01). The retry's `SKIP LOCKED` removes that wait, so the inactive mirror
  commits even when pointer cleanup is deferred. An explicit void is not the
  waiter in that overlap: it holds the Payment row until its own link change
  commits, and an enqueue that starts only then does not take the existing-note
  branch on the voided note.

Two real-PostgreSQL proofs hold the void open on another connection and show
the waiting write queued behind it, then find the link inactive with its
status after both commit: `xero-refund-request-note-void.realdb.test.ts` for a
request's note, and `xero-canonical-refund-note-void-race.realdb.test.ts`
for the canonical note through the real `createXeroCreditNote` retry, with the
pointer released. The canonical suite also forces an inbound first insertion
of a missing mirror, for VOIDED and DELETED, and proves the caller's rollback
leaves neither the mirror nor its reservation. A further case seeds that void
already committed, with the pointer still naming the note, and queues a
statusless retry ahead of a writer that holds the Payment row and then waits
for the same link. The retry finishes while that row is held, the mirror stays
inactive and VOIDED, and the pointer stays until the Payment row is free. A
separate busy-Payment case forces the same nonblocking branch and proves fresh
metadata commits while the pointer stays put; the existing nightly heal then
selects that inactive shape and releases it.
`xero-refund-note-stale-live-status.realdb.test.ts` (#4288) holds a live
reading at a gate while the void commits, then releases it: for the
bank-transfer canonical note through the real inbound reconcile, a Stripe
per-delta note through the real status recorder, a per-refund note and a
refund request's note. Each ends inactive and VOIDED, the pointer null, and the
replacement sibling alone covering. It also queues a live reconcile on the
void's row lock, orders two live readings by `UpdatedDateUTC`, and has a stale
live write K finish while a Payment-first enqueue F holds the Payment: K never
waits on the Payment row F holds. The inbound recount reads the note's row after
the payment rows instead of remembering its link write's verdict. The suite
pins the schedule A's link write, then B's void and B's recount, then A's
recount: A counts the void and leaves the total B lowered.

A's claim alone cannot see a void that commits between A's reads and its
claim: the void's link write changes no Payment column the claim compares
unless the payment's pointer names the note. For a payment holding the note's
own refund-note row, A decides in one short transaction, inline in the recount:
the Payment row (`lockPaymentForRefundedTotal`, `FOR NO KEY UPDATE`), then a
plain re-read of that link row, then the as-read claim, or nothing when the row
no longer counts (one retry at most; a second fails the inbound event, which
is retried after its backoff, #4095). An
unchanged verdict also checks the payment as read under the lock. No provider
call runs in it, and it takes no other lock. Its budget is the Payment row's,
`PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS` (`{ maxWait: 10_000, timeout: 30_000 }`,
shared since #4656 with the refund-note create's record, and since #4200
with an explicit void's own link write), because the nightly
bank-void follow-up holds the Payment row for up to 30s.

Lock order. The recount ran outside any transaction before #4288 and takes only
this row. A write that keeps a stored void holds the link row and tries the
Payment pointer with `SKIP LOCKED`, so it never waits on the recount. An
explicit void takes the Payment row before its link (#4200), so it waits on
the recount's Payment lock without holding the link. The hand-made answer takes its Payment row, then the link.
This transaction takes the Payment row and only reads the link, never waiting
on a link row lock, so none of these is a cycle (`INV-LOCK-001`, `INV-LOCK-002`).
It takes no advisory key, so `INV-LOCK-003`'s registry gains no entry.

Every outcome is some serial order of A and the void. A void committing after
A's locked re-read is "A, then the void, then B". B's recount queues on A's
lock, or, with a pointer naming the note, the void's link write itself queues
there, on the Payment row and not yet holding the link; either way B sees A's write. On a bank transfer B lowers the total back. On a card the
ledger is raise-only (`INV-ADDPAY-021`, #1353): A's raise stands, and B raises the
refund-ledger-divergence alert, but only as far as Stripe's recorded refunds back
it. Since #4444 a card recount never rises above them (owner, 23 Nov 2026), so
with none beyond the ledger A writes nothing and the limit does not arise. The inbound void runs its own recount; the
Stripe status recorder runs none. The suite pins the void before A's locked
re-read (A writes nothing, bank and card), a row deactivated there, and the void
after it: per-refund, pointer-named canonical and card (the void waits on
A's Payment row before it takes the link). Each run asserts which statement is the waiter. A stale reading's
allocations and refund payments are skipped only where the row, in either
refund-note role, is VOIDED/DELETED when they are written.

**A payment's account-credit note (#4347).** Its `ACCOUNT_CREDIT_NOTE` link
write joins `keepStoredRefundNoteVoid` through its own branch in the link
normaliser (`isAccountCreditNoteLinkOf`), which returns before any refund-note
branch: it reserves and locks only that one link row, re-reads it and applies
`judgeRefundNoteWrite`. It never reads or locks the Payment row, retires no
sibling and moves no pointer; a kept write leaves `active` as the row holds it.
No advisory key and no new statement (`INV-LOCK-001`, `INV-LOCK-003`: the row
lock is already the guard's inventory entry for `xero-refund-note-status.ts`).

Transaction boundaries, traced on `main` after #5231 and #5302 (#4279):

- the inbound reconcile writes each link in its own `upsertXeroObjectLink`
  transaction, which commits before the recount starts. The recount's locked
  decision then takes the Payment row and plain-reads both roles' rows of the
  note; the allocation repair and the outside-spend mirror (#4270), later, each
  take the member's credit key (`lockMemberCreditLedger`) and plain-read the
  note's account-credit rows under it (the mirror through its
  `readingIsCurrent` dependency, which the nightly mirror sweep passes too,
  read outside any transaction). No
  transaction holds the account-credit row while it waits on Payment or the
  member key, so the order is link, commit, then Payment or member
  (`INV-LOCK-002`);
- an outbox completion writes the link after its operation row's guarded claim
  (`completeWithClient`); the account-credit completion carries no
  `canonicalRefundNote`, so it takes no Payment row;
- the Payment-first writers - #4200's explicit void of a refund credit note and
  #4279's adopting completion - lock the Payment row, then a
  `REFUND_CREDIT_NOTE` row. Neither writes, reserves or locks an
  `ACCOUNT_CREDIT_NOTE` row, including in `extraLinks` and a refused claim's
  `recordLinks`, so their rows are disjoint from this one and there is no cycle.

`xero-account-credit-note-stale-live-status.realdb.test.ts` proves the $200 /
$100 Internet Banking example both ways round (void then older AUTHORISED, and
the reverse), with the waiter on the held row asserted through
`pg_blocking_pids`, plus a card control. A further case holds the Payment row
in a Payment-first transaction: the older reconcile's account-credit link write
commits without waiting, its recount is the statement queued on the Payment
row, and the held transaction then writes an explicit refund-note void and
commits beside it. `advisory-lock-guard.test.ts` pins the three orders.

**An allocation Xero no longer lists (#4447).** After the credit-note link
writes, and before the recount, a live reading records this note's allocation
links for the invoices `buildCreditNoteAllocationTargets` still lists, and
turns off its active `MODIFICATION_CREDIT_NOTE_ALLOCATION` and
`CREDIT_NOTE_ALLOCATION` links for every other invoice
(`writeCurrentCreditNoteAllocation`, `retireUnlistedCreditNoteAllocations`).
Each of those is the link funnel inside the transaction that locks that one
allocation row and re-reads its stamp. A still-listed invoice first reserves a
missing row (`createMany`, `skipDuplicates`, inactive) so two first writers
serialise on it; a removal does not, because that row is already there. A
stored stamp newer than the reading leaves the row as that newer write
recorded it, so an older reading cannot turn a removed allocation back on or
switch a newer one off. It takes no advisory key, so `INV-LOCK-001`,
`INV-LOCK-002` and `INV-LOCK-003` are unchanged: the only lock is that one
row, and nothing else is taken while it is held, except the `Payment` row a
bank-transfer write takes before it (#4449, below). A
same-invoice link at an older amount stays active; the recount keeps the
newest. A live reading a stored void or a newer snapshot refuses turns nothing
off, nor does a voided reading of any note but a modification note. #5289 A
(owner decision D1): a VOIDED or DELETED reading of a modification note lists
nothing, so every allocation link of the note still active goes off, each
through the same write as a removal (its payment's `Payment` row, then the
link, then the decision below); the payments it decided join the sync's
recount (`held.recountedPaymentIds`, one floor alert per sync attempt). The
links are found by `active: true` (`bankTransferPaymentsOfNoteAllocations`), so
a sync stopped after the first of two finishes the second on its retry. #5562:
a card payment on an allocated invoice takes no lock there; after the removal,
a plain read of every allocation link of the note, on or off
(`readCardPaymentsCountingNoteAllocations`), names the card payments only, and
they join the same recount, which decides each under its own claim
(raise-only floor, #1353). A bank-transfer payment is not named there, so a
retry that finds its link already off recounts and alerts it no more than
before. #5714: a recount that decides one payment twice (its main pass, then
the spill pass after an anchor whose figure moves that payment's share) sends
that payment's floor alert once, with its last decision
(`sendLastDecisionFloorAlerts`).

**The allocation write decides a bank-transfer total (#4449).** For a
modification note, an allocation write, turning a link on or (review item 4)
off, whose invoice names exactly one bank-transfer payment by the settle's own
rule (#5289 C, `bankTransferPaymentIdsOfInvoices`: its own invoice id or an
active `PRIMARY_INVOICE` link), takes that `Payment` row FIRST (`lockPaymentForRefundedTotal`,
`FOR NO KEY UPDATE`), then reserves and locks its allocation row as above,
writes it, and decides the payment's whole refunded total under the row
(`decideLinkedRefundedTotalCents`, then `decideXeroRefundedColumns`: the clamp
of the Xero figure, the card raise-only floor (#5289 E), the bank-transfer
floor of `INV-ADDPAY-021` with the corrections counted (#5289 D), the status
rule). A payment's total counts one invoice's allocations, its own or the one
its only link names (`decisionInvoiceIdsOf`), the one the settle decides it
with. Under the lock it first re-reads the payment and asks the same rule on
its transaction; if it is no longer that invoice's one bank-transfer payment,
it decides nothing.
It writes through a claim on the row as re-read (status, refunded total,
`updatedAt`) whenever the total or status changes or the link was written,
and always moves `updatedAt` forward, so a lock-free recount that read the
links before this write loses its claim and decides again. A lost claim
throws and rolls the allocation write back, so nothing is half-written. The
floor alert is never sent inside it: the write or removal holds it as soon as
its transaction returns, whenever the total is held at the floor, moved or
not, and the sync sends it in a `finally` (`withHeldFloorAlerts`), only for a
payment its recount did not decide (a removed invoice's payment, or a
correction's payment whose receipt counts no correction); the recount alerts
the rest. A sync that fails after its writes still sends the held alerts for
payments its recount does not decide; the recount's own alerts come with the
retry. Each payment is alerted once per sync attempt. Budget:
`PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`. No provider call runs in it and it
takes no advisory key, so `INV-LOCK-003`'s registry gains no entry. Order
(`INV-LOCK-002`): the kept settle takes `lock(1)`, lodge, member, then the
`Payment` row and reads links plainly; the recount and an explicit void take
the `Payment` row and then only a refund-note link; the canonical-link healer
takes a `CREDIT_NOTE` link and then the `Payment` row, both `NOWAIT`. No
writer takes an allocation row and then a `Payment` row, so none is a cycle.
A settle that commits first is read by the write, whose re-decided total counts
the receipt it captured; a write that commits first is read by the settle. A
card payment, or an invoice matched to several bank-transfer payments, takes no
`Payment` row here and is decided by the recount alone; since #5289 C a payment
found only by its link is locked and decided like any other.

**The app's own allocation of a note decides it too (#5289 B).** When the app
creates an edit's (or a clearing) note and allocates it, or a retry finishes
that allocation, the completion's links carry `NOTE_ALLOCATION_ROLE`.
`completeXeroSyncOperation` hands such a completion to `completeUnderPaymentRows`
(`xero-payment-first-completion.ts`), the transaction #4279 opened for a
refund note's pointer: every `Payment` row either intent names, as one sorted
set (the adopted note's payment, and the one bank-transfer payment of each
allocated invoice by the settle's rule), then the operation row's guarded
claim, then the links, then each payment's whole total decided under its row
(`decideBankTransferRefundedTotal`, moving `updatedAt`). A claim refused before
its links writes and decides nothing; a success refused on a later claim's row
that still records its links decides; a PARTIAL decides for the links it
carries. An injected store is refused. Budget:
`PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`; the floor alert goes out after the
commit. Order (`INV-LOCK-002`): `Payment` rows, then the `XeroSyncOperation`
row, then link rows; no writer takes an operation row and then a `Payment`
row (the settle, the refund-note record and resolve take `Payment` first), so
none is a cycle. `advisory-lock-guard.test.ts` keeps every writer of the role
on one of these two paths, bar one: the booking repair tool's link backfill
(`xero-booking-repair-passes.ts`) takes no `Payment` row, so it takes the link
row alone (`FOR UPDATE`) and never switches a retired row back on (an
operator's review instead); a missing row it creates bare, with no amounts, so
it counts nothing until the note's sync writes it. A removal waits on that row
lock; neither takes a `Payment` row after the link, so no cycle.

**A note's own status is written under its `Payment` rows (#5251).** Owner
decision, 28 Nov 2026. The inbound sync writes a modification note's own
`MODIFICATION_CREDIT_NOTE` link (its status, a void included) through
`writeCreditNoteLinks` (`modification-note-status-write.ts`). When the write
changes whether the note counts (a cancelled reading, or a live one over a
link that is missing, off or cancelled), it first takes the `Payment` row of
every bank-transfer payment the note's active allocations name
(`bankTransferPaymentsOfNoteAllocations`, the removal's read), ids sorted,
then writes the note's link rows in one fixed order, then decides each total
under the rows (`decideBankTransferRefundedTotal`, moving `updatedAt`), all in
one transaction with `PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`. The payments are
read again under the rows; an allocation committed in between that names a
payment not held rolls the write back, and it runs again (three attempts,
then the event is retried). A settle holding a row has either committed before
the status changes, and its total is decided again here, or waits and reads
the status this write left. The settle's commit frees the row and `lock(1)` at
once, and PostgreSQL does not promise which waiter goes next: a cancel queued on
`lock(1)` reads this write's total, or goes first and reads the settle's with
the note still counted, as a cancel made before the void does. This write then
decides the total after that cancel: the credit the cancel recorded holds the
bank-transfer floor, and an officer is alerted once Xero has the credit's own
note.
A live reading over a live link changes nothing a total reads and keeps the
funnel's own write with no `Payment` row, so the sync's first wait on the row
is still its allocation write or removal, and a newer reading's removal queues
behind the settle alone. The note's other links
keep the funnel (a refund note's void takes its row there, #4200). Order
(`INV-LOCK-002`): `Payment` rows, then link rows, as the allocation write; no
new key, and `lockPaymentForRefundedTotal` is still the one statement.
`kept-settle-queued-cancel.realdb.test.ts` drives a void before and during the
settle (VOID cases); without the rows the queued reader finds the note voided
and its amount still counted. Its CANCEL FIRST cases drive a cancel that beats
the change: what it credits, and what tells an officer.

**A lowered bank-transfer total records what it leaves above the booking
(#5561, `INV-PAY-180`).** `recordUncountedNoteExcess`
(`uncounted-note-excess.ts`) runs on the caller's transaction, after its claim
on the payment is won and while it holds that `Payment` row. It reads the
booking's price, what is owed, what its supplementary invoices bill (raised or on their way) and any open
hand-back plainly, then inserts one
admin-only `BookingEvent` marker, so the marker commits or rolls back with the
total. Two writers call it: `decideBankTransferRefundedTotal` (the allocation
write and removal, the note's status write, the outbound completion), which
already held the row, and the recount, which now lowers a bank-transfer total
that is not its own refund note's inside `PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`
under `lockPaymentForRefundedTotal` instead of in one autocommit statement. Its
claim is unchanged, so a lost one still writes nothing and records nothing. The
row is the only lock it asks for (`INV-LOCK-001`). The insert's foreign-key check
then takes `FOR KEY SHARE` on the parent `Booking` row, after the `Payment` row.
That closes no cycle (`INV-LOCK-002`): the other `Booking` row locks are
`FOR NO KEY UPDATE`, which it does not conflict with, and the one `FOR UPDATE`
on that table (`requested-room-write.ts`) takes no `Payment` row; a booking is
hard-deleted only as a draft, which holds no recorded bank transfer. With no
advisory key, `INV-LOCK-003`'s registry gains no entry. The price is read
without `lock(1)`: an edit committing beside it can leave the alert's figure at
the price before the edit; the alert moves no money and its reader checks Xero.
No send runs inside; the inbound cron sends the marker's alert.

Two more sites belong to that marker, both on locks above. The paid cancel's
claim (`claimPaidCancellation`) calls `recordCancelKeptNoteExcess`
(`uncounted-note-cancel.ts`) under every lock it already holds, global, lodge,
the member's credit-ledger key where the booking has a member
(`lockMemberCreditLedger`) and then the `Payment` row: plain reads, a cut or
close of this booking's unsent markers, each claimed on its snapshot as read (the
sender stamps a sent one without the row), and at most one new marker, all after
its own claim is won, so a lost claim records nothing. And before a send the
inbound cron runs `recheckUncountedNoteExcess` in a transaction of its own
(`PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS`) that takes the `Payment` row through
`lockPaymentForRefundedTotal`, first and alone, re-reads the figures and what a
note the marker names still leaves (`readStoppedNoteCapCents`, plain reads; no
cap for a note split over another invoice), and either returns them or closes
the marker by a claim on its id, its open reason and its snapshot as read. It
writes no money and no status, takes no advisory key, and holds nothing a
counterpart could wait on behind it (`INV-LOCK-001`, `INV-LOCK-002`); the send
follows its commit.

Inside the settle's or the write's own transaction (READ COMMITTED), #4370's
failed-later card refund reads (`readFailedCardRefundRecountCentsIn`) are taken
again until two whole readings agree, at most four times, then the writer
throws and its event is retried: a refund note's link write takes no `Payment`
row, so it can commit between those statements. The recount reads them in one
read-only snapshot. `kept-settle-queued-cancel.realdb.test.ts` drives both
commit orders and a fold above the rows, each with a writer queued on `lock(1)`
and the `Payment` row that must find links and total in agreement whichever
waiter wakes first, through the real inbound sync (#5289 G), for a payment
named only by its link (C) and for the outbound completion (B); `kept-settle-failed-card-refund.realdb.test.ts` drives a
keep over a failed-later card refund on a bank transfer.

**Mixed releases.** The own-row-first order is consistent within this release;
the old canonical writer takes siblings before its own row. Running both on
the same note with an active historical sibling can deadlock (40P01). The
[deploy and rollback boundary](xero/ARCHITECTURE.md#flow-2--inbound-reconciliation-webhooks--incremental-cursors)
therefore excludes old refund-note writers, including web/direct retries,
before new ones start. Nightly healing of old mirror state does not make the
two lock orders compatible.

## The link funnel's metadata merge: one statement, no lock (#4445)

A link write with `mergeMetadata` (the inbound reconcile, the refund-note
status recorder and answers, the canonical-link heal, a school's contact link)
lays its record over the stored metadata instead of replacing it. Before #4445
the funnel read the stored metadata with no row lock and wrote the JavaScript
spread, so two writers of one link that both read before either wrote kept
only the later writer's keys. That held for a missing row too: both first
writers read nothing, and the second's upsert overwrote the first's insert.

The upsert now writes no metadata on that path, and one `UPDATE` keyed on the
row it wrote applies the merge (`xero-object-link-metadata-merge.ts`): jsonb
`||` over a stored object, less any key the record sent as `undefined`, or the
value whole over anything else. That is the spread's meaning, top-level keys
only. Under READ COMMITTED the statement re-reads the row it updates, and the
upsert before it already holds that row in the same transaction, so a second
writer's merge lands on the first's committed result. It adds no row lock, no
advisory key and no lock-order edge: the row it touches is the row the upsert
just took. It writes no money column, no booking status and calls no
provider, so it joins no advisory cohort (`INV-LOCK-001`) and
`INV-LOCK-003`'s registry has no entry for it. Refund-note writes still take
their own row first (above); the merge then runs inside that lock.

Each value the old spread wrote is still written, with one difference: a
stored value is no longer re-run through `sanitizeForJson`. A value written
through the funnel was redacted then; one written directly, such as the bank
refund void marker's free-text note (`writeBankRefundVoidMarker`), is now kept
as written rather than masked on the next merge. Redact such a value at its
own writer if it needs it. During a blue-green overlap an
old-release writer still reads then writes, so the window closes when the old
colour stops.

`xero-object-link-metadata-merge.realdb.test.ts` holds two writers at the
funnel's upsert until both arrive, past the old read and before either write,
on an existing row and a missing one. Both keys survive; on the pre-#4445 code
all four cases lose one. It also compares the statement with the old spread
across stored and incoming shapes.

#4657: the same merge serves a second writer that is not the funnel. The
erased-member contact status check (`recordObservation` in
`xero-erased-member-contact-status-check.ts`) found each retired Member
`CONTACT` link with `findMany`, read its metadata and wrote back a spread, so a
concurrent writer's key on that link could be lost. It now selects only the row
ids and calls `mergeXeroObjectLinkMetadata` with a plan from
`planXeroObjectLinkMetadataMerge`, with the same top-level meaning. It takes no
lock and joins no advisory cohort for the same reason: it writes only link
metadata. `xero-erased-contact-status-metadata.realdb.test.ts` holds the
observation between its read and its write while another writer merges a key;
on the old read-then-write code that key is lost.

## One Xero contact, one local home: the contact-home key (#3367)

**Audience: developer.** The rule this key enforces is `INV-INT-018`
([`invariants/integrations.md`](invariants/integrations.md)); this section is
the lock topology only.

### The invariant and why a key was needed

Since [#3366](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3366)
two columns can hold one Xero contact id: `Member.xeroContactId` and
`Organisation.xeroContactId`. Each is `@unique` within its own table, and **no
database constraint spans two tables that way**, so exclusivity has to be
enforced by the writers.

The enforcement is a read — "does the other table already claim this id?" — and
a read cannot see an uncommitted concurrent link. Neither record's own key helps:
the member writer holds a member key, the organisation writer holds an
organisation key, and they never collide. The invariant is a property of the
CONTACT, so the serialisation point has to be keyed on the contact. Same
reasoning that gave `lockBookingMemberNights` its own family.

### The keys

| Key | Minted in | Taken by |
| --- | --- | --- |
| `pg_advisory_xact_lock(hashtext('xero-contact-home:<contactId>'))` | `src/lib/xero-contact-home.ts` (`lockXeroContactHome`) | every contact-linking writer, measured by `xero-contact-linker-census.test.ts` |
| `pg_advisory_xact_lock(hashtext('xero-organisation-contact:<organisationId>'))` | `src/lib/organisation-xero-contacts.ts` (`lockOrganisationXeroContact`) | the organisation resolve, and the school contact details edit (#5245) |

Both are domain-keyed `hashtext` locks in their own namespaces. Neither joins the
global lock(1) cohort and neither is a capacity key, so `INV-LOCK-001`'s tier
question is answered "neither tier": they serialise an identity claim, not a
status transition and not a bed.

### Acquisition order (`INV-LOCK-002`)

**Entity ADVISORY key first, then the contact-home key, and only then any
`Member` ROW lock.** Six SITES, seven writers — the bulk import contributes two,
one per member-create branch, and they take the key identically:

| Writer | Order |
| --- | --- |
| `findOrCreateXeroContact` phase 2 (`xero-contacts.ts`) | `hashtext(<memberId>)` → `xero-contact-home:<contactId>` → member row `FOR UPDATE` |
| `commitManualXeroContactLink` (`xero-manual-contact-link.ts`) | `xero-contact-home:<contactId>` → member `FOR UPDATE` fence |
| `findOrCreateXeroContactForOrganisation` phase 2 | `xero-organisation-contact:<organisationId>` → `xero-contact-home:<contactId>` → member row `UPDATE` (only when the transfer fires) |
| `POST /api/admin/xero/import-member-contact` | `xero-contact-home:<contactId>` → `Member` INSERT |
| `applyInboundMemberContactPatch` (`xero-contact-create-recovery.ts`, #2939) | `xero-contact-home:<contactId>` → member `FOR UPDATE` fence. The refusal runs only where the patch CLAIMS the link; a blank-field backfill onto the record that already holds the contact claims nothing |
| the bulk member import's two member creates (`xero-member-import.ts`, #2939) | `xero-contact-home:<contactId>` → `Member` INSERT → refusal inside the same transaction, so a contact an `Organisation` holds takes the new row down with it |

Because every participant reaches a `Member` row only with the contact-home key
already held, the wait graph has no cycle. The last two rows arrived with
[#2939](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/2939), which
closed the two paths `INV-INT-019` had exempted; the bulk person-contact seeding
that issue built needs no row of its own, because it holds no transaction across
contacts — it calls `findOrCreateXeroContact` once per member, so the first row
above is taken and released once per member exactly as for a single invoice.
Only ONE contact key is ever taken per transaction, so the sorted-key discipline
the member families need does not apply here.

#### A school's contact details edit: the organisation contact key (#5245)

`updateSchoolOrganisationContact` (`school-organisation-contact-edit.ts`) is the
officer's correction of a school's own email and phone. It is not a linker — it
never writes `xeroContactId` — so it is not in the table above, but it takes the
organisation key, through the one mint, and nothing else:

`xero-organisation-contact:<organisationId>` → re-read the `Organisation` →
guarded `updateMany` on the `updatedAt` the officer loaded → audit row → the
contact-details outbox row INSERT, all in one transaction.

- **Why the key.** The edit re-reads `xeroContactId` to decide whether to queue a
  Xero update. Under the key the resolve's phase-2 link write cannot commit
  between that read and the edit's commit. The resolve builds its create in
  phase 1, outside the key, so phase 2 re-reads the email and phone under it
  and queues the same row when they moved since phase 1
  (`enqueueOrganisationContactDetailsIfMoved`). A school being given its
  contact is therefore created from the corrected record or gets a queued
  row — never neither.
- **Two officers.** Saves of one school serialise on the key; the second re-reads
  a moved `updatedAt` and is refused (409) before it writes. The guarded
  `updateMany` is the second line. The edit sets `updatedAt` itself, at least one
  millisecond past the old value, because `@updatedAt` is the app's clock and two
  saves inside one millisecond would otherwise leave the token unchanged — the
  real-PostgreSQL proof in `school-organisation-contact-edit.realdb.test.ts`
  fails without it.
- **Order.** It takes only this key, and no contact-home key or `Member` row, so
  it adds no edge to the order above. No provider call runs inside it: the outbox
  sends the details later, reading them fresh.

**That the table is COMPLETE is measured rather than remembered.**
`src/lib/__tests__/xero-contact-linker-census.test.ts` reads the tree from disk,
finds every site that writes a non-null `xeroContactId` onto a `Member` or an
`Organisation`, and fails when the set is not the declared one — so a seventh
site cannot be added without somebody being asked which of these orders it
takes. `createXeroContactForMember` needs no key at all, for the reason
`INV-INT-018` gives: a contact Xero minted a moment ago can have no other home.
Writers that only CLEAR the column — `takeXeroContactFromSchoolsOwnMember`'s
first half, member merge's Xero teardown, the deletion fence, the admin unlink —
are not linkers: an unlink cannot give a contact a second home.

#### The order this replaced, and the deadlock it described

Until [#3367](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3367)'s
review round, this section said "entity key first, contact-home key **last**,
always" and added that nothing else was acquired while the contact key was held.
Both halves were false, and together they described a cycle rather than
preventing one.

`takeXeroContactFromSchoolsOwnMember` clears the holder's `Member.xeroContactId`,
which is a `Member` ROW lock, and it does that **while holding the contact-home
key**. The member-side linkers took the row lock first and then waited for the
contact key. So:

- the organisation resolve holds `xero-contact-home:<c>` and waits for member
  row `m`;
- the member linker holds row `m` and waits for `xero-contact-home:<c>`.

Reachable on the pair the transfer's own docblock calls reachable on purpose: a
credit note on the school's earlier booking, against the new booking's invoice.
Postgres breaks it by aborting one transaction with `40P01`.

The fix is the order above — the contact-home key moved AHEAD of the member row
lock in both linkers — and restating the rule as one about row locks rather than
about "last", because "last" is what made a row lock look like it did not count.

### The one transfer runs under these same locks

A returning school's contact is held by the invented school member of an earlier
booking, and the organisation TAKES it rather than being refused (owner decision,
13 September 2026). That hand-over is three writes — clear `Member.xeroContactId`,
deactivate the member's `CONTACT` object link, write the audit row — plus an
`Organisation.xeroContactId` update, and **all four are statements in the same
phase-2 transaction, under both keys already held**. So they commit or roll back
together: a failure later leaves the member holding the contact, which is the
state it was already in, and the contact-home key held across the whole of it
means no concurrent linker can claim the id in the gap between the clear and the
set.

The four legs that establish the member is *this school's own* are read inside
that transaction too, never taken from the caller — `INV-INT-018` lists them.
The refusal then runs immediately after the transfer and is unchanged, so a
transfer that declines to fire can only ever produce a refusal.

### What is inside the transaction, and what is not

**No provider call, on any of the four paths.** The organisation resolve copies
`findOrCreateXeroContact`'s three-phase shape for exactly that reason (F7,
[#1355](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/1355)): every
Xero call — authentication, the search, the create and its retry sleeps — happens
in phase 1 outside any transaction, and phase 2 is a short locked transaction
doing local reads and one local write. Holding a lock across the provider call is
the failure that restructure removed and must not be reintroduced here.

Concurrent duplicate CREATES are prevented by the organisation-scoped Xero
idempotency key, not by the lock — the lock is only about which local record ends
up holding the resulting id.

### Counterpart writers, and the one that does not take it

Every writer of `Member.xeroContactId` and `Organisation.xeroContactId` was
enumerated for this change. Three take the key and the refusal. One does not:

- **`xero-member-import.ts`** links members onto pre-existing Xero contacts in
  bulk, walking mapped contact GROUPS. It is deliberately outside this protocol.
  A school's organisation contact reaches it only if an operator puts that contact
  into a membership group, bulk contact seeding is
  [#2939](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/2939)'s
  subject, and the import's shape — many writes across one long pass — is not the
  short-transaction shape this key assumes. Stated rather than left to be found,
  and pinned by the reader census in
  `src/lib/__tests__/organisation-reader-contract.test.ts`.

### This is bounded

[#3369](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3369) removes
the invented school member, which is the other home. The overlap opens when
[#3367](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3367) first
links an organisation and closes there. When it does, both keys can go with it —
but not before, and not by assumption.

## The migration lock timeout (#3377)

Everything above is about locks the *application* takes. This is about the one a
**schema migration** takes, which is the most dangerous lock request this system
ever makes and for months had no bound on it at all.

### What the problem was

`ALTER TABLE` needs `ACCESS EXCLUSIVE`. If any transaction from the draining
colour still holds a conflicting lock on that table — a long report, an open
admin session, a stuck worker — the migration joins the lock queue. PostgreSQL's
lock queues are **ordered**, so from that moment every later reader of the table
queues behind the migration too, including reads that would otherwise have
succeeded instantly. The tables involved are the ones a member touches:
`Booking`, `Member`, `Payment`.

With no `lock_timeout` the setting resolves to `0`, which PostgreSQL reads as
*wait forever*. Nothing ended that state except an operator noticing.

Eighty rows of [`BLUE_GREEN_MIGRATION_SAFETY.tsv`](BLUE_GREEN_MIGRATION_SAFETY.tsv)
had been telling operators otherwise — "let the deploy guard stop on lock
timeout" — for months. A mitigation named in the artifact somebody reads before
a deploy is worse than no mitigation, because it stops them planning for the
case.

### What is set, and where

The `migrate` service in `docker-compose.yml` — the service whose `command` is
`prisma migrate deploy` — carries the bound as a libpq startup parameter on its
`DATABASE_URL`:

```
…/tacbookings?connection_limit=2&pool_timeout=10&options=-c%20lock_timeout%3D${MIGRATION_LOCK_TIMEOUT_MS:-5000}
```

`options` is applied at connect time, so the bound is in force for everything
that connects on **this** URL: the migration statements themselves, and the
`prisma migrate status` the deploy script runs after them. **It is set on the
service and not in the deploy script** because that is what reaches the
connection migrations are applied on, rather than only the one command the
script happens to call.

It does **not** cover the shadow replay inside `prisma migrate diff`, and an
earlier version of this passage said it did. That replay connects on
`SHADOW_DATABASE_URL`, which `validate_prisma_schema_matches_migrations` in
`scripts/run-production-blue-green-deploy.sh` builds without an `options`
parameter, and which `prisma.config.ts` wires straight through. Bounding it
would buy nothing: the shadow database is created empty for that one check and
dropped after it, so no other session is holding a lock on anything in it.

No application connection is touched: the web slots, the cron leader and every
`PrismaClient` in `src/` still connect with no `lock_timeout`, which is why the
member-merge helper above can still say `DEFAULT` resolves to `0`.

`scripts/run-production-blue-green-deploy.sh` refuses the deploy at step 3 —
before it pulls an image — if the option is not on the URL the migrate service
will actually receive, or if the value in force is `0` or at/over the ceiling
below.

It establishes that by running `docker compose config` and reading the
`migrate` service's resolved `DATABASE_URL` out of it, rather than by parsing
`docker-compose.yml`. That distinction is the whole of the guarantee. Compose
does not read only the tracked file: `COMPOSE_FILE` in the deployment host's
`.env` names an overlay as well, and a `docker-compose.override.yml` is merged
with no configuration at all — so an overlay can take the bound off without the
tracked file changing, and a check that reads the tracked file would report a
bound the container never receives. Asking Compose is what makes "the value
checked is the value the migrate container gets" true rather than aspirational.

`0` is the trap worth naming:
it is the natural way to write "turn this off", and PostgreSQL reads it as *wait
forever* rather than as *unset*, so the most obvious disabling gesture silently
restores the exact exposure the guard exists to remove.

### Why 5000 ms — both bounds

The value is measured rather than chosen, and both bounds are recorded so the
next person can re-measure instead of inheriting a number.

**Floor, measured.** The repository's complete migration history was applied to
an empty PostgreSQL 16 with `log_lock_waits = on` and `deadlock_timeout = 1ms`,
so the server logged every lock wait over a millisecond. It logged **none** —
371 migrations, about 27 seconds of wall time, zero waits. (The instrumentation
was proven live by the contended run below, which logged its wait at 1.102 ms.)
An uncontended deploy therefore pays nothing for this bound at any value above
about a millisecond; the floor is set by contention a healthy deploy should
survive, not by the migrations themselves.

That the measurement ran against an *empty* database does not weaken it, and the
reason is worth stating because it is the obvious objection. `lock_timeout`
bounds only the time a statement spends **waiting** for a lock, never the time it
spends holding one. A table rewrite on a club's real data takes longer to run,
and that is unaffected by this setting; what it does not do is take longer to
*acquire*, because acquisition time is a function of who else holds the lock and
of nothing else.

**Ceiling, 10 000 ms.** It comes from the web slots' own connection string:
`connection_limit=10&pool_timeout=10`. A reader blocked behind the migration
holds its pool connection for the whole wait — the same mechanism the pool note
in `docker-compose.yml` already records for advisory-lock waiters — so ten
blocked requests exhaust a slot's pool and every further request is refused with
Prisma `P2024` after `pool_timeout`. At 10 s or more this guard cannot fire
before the serving colour is returning errors to members, so it would be
decoration.

That ceiling has **one home, and it is `pool_timeout` itself**. Both things
that enforce it derive it rather than restating it:
`MIGRATION_LOCK_TIMEOUT_CEILING_MS` in
`src/lib/__tests__/helpers/migration-lock-timeout-config.ts` reads it out of
`docker-compose.yml`, and the deploy script reads it out of the same resolved
Compose model it reads the bound from, taking the lower of the two web colours
because a deploy does not get to choose which one is serving. So the highest
value the script will accept is one millisecond under it — today `9999` — and
raising `pool_timeout` moves both at once. It was briefly a hard-coded `9000`
in the script while the helper derived `10000`, which is two homes disagreeing
about the rule as well as the number.

**5000 ms** sits at half the ceiling and about 5000x the measured floor. It is
deliberately *tighter* than `MEMBER_MERGE_PARTICIPANT_LOCK_TIMEOUT_MS` (10 s),
this repository's only other `lock_timeout`: merge bounds a wait inside one admin
transaction, whereas a migration's `ACCESS EXCLUSIVE` wait queues every later
reader of the table, so the migration bound must be the tighter of the two.

### What a blocked migration actually does — measured

Against PostgreSQL 16 with Prisma 7.10, with a transaction holding `ACCESS SHARE`
on `Booking` and a pending `ALTER TABLE "Booking"`:

| | Without the option | With `lock_timeout=5000` |
| --- | --- | --- |
| `prisma db execute` running the same DDL | waited out the blocker (10.5 s) and succeeded | cancelled at exactly 5 000 ms |
| `prisma migrate deploy`, no `BEGIN;` in the file | — | exit 1, Prisma `P3018`, SQLSTATE **`55P03`** |
| `prisma migrate deploy`, file with its own `BEGIN;` | — | exit 1, `current transaction is aborted`, **neither code** |
| `_prisma_migrations` row | — | present, `finished_at` NULL, `applied_steps_count = 0` |

The next `migrate deploy` then refuses with **`P3009`** until the operator runs
`prisma migrate resolve --rolled-back <name>`, after which a retry in a quieter
window applies cleanly. This was measured end to end for both kinds of file.

Whether anything was applied depends on the file. With its own `BEGIN;`, the first
error rolls back the whole file. Without one, it depends on how Prisma sends it.
Prisma splits most files and sends one statement at a time, each committing on its
own, so a timeout on a later statement leaves the earlier ones in the database,
still with `applied_steps_count = 0`. A file it does not split goes as one query,
which PostgreSQL applies whole or not at all; a `DO` block had that effect in every
file tried. The `STATEMENT` in the PostgreSQL log shows which happened: it is either
one statement or the whole file.

Where earlier statements stayed, `--rolled-back` is wrong: the next deploy runs the
file from the top and normally stops on `already exists`. This was measured with
`20261227010000_add_calendar_event_work_party_link` and a writer holding
`WorkPartyEvent`. The file has to be finished by hand and recorded with
`--applied`.

The operator's copy of all of this is
[`PRODUCTION_UPGRADE_RUNBOOK.md` 2.1a](PRODUCTION_UPGRADE_RUNBOOK.md#21a-step-1320-stopped-on-a-lock-timeout).

### What proves it stays true

- `src/lib/__tests__/migration-lock-timeout.realdb.test.ts` — real PostgreSQL:
  the bound is reported on a connection opened with the shipped option, a
  blocked `ALTER TABLE` is cancelled at it with `55P03`, the same statement
  **without** the option waits for the blocker and succeeds, and Prisma's schema
  engine threads the option rather than dropping it.
- `src/lib/__tests__/blue-green-ledger-named-controls.test.ts` — no ledger row
  may name a control the repository does not implement. It fails if the option
  is removed, if the default reaches `0` or the ceiling, or if the real-DB proof
  is unplugged from CI.

## Rules of thumb when working here

- **Adding a capacity claim?** Take `acquireLodgeCapacityLock(tx, lodgeId)` on
  the booking's own lodge and follow read-key → lock → re-read. If the same
  transaction also performs a global-cohort lifecycle or settlement-money
  transition, take `lock(1)` FIRST (`INV-LOCK-002`).
- **Adding a global-cohort transition (cancel/capture/settle/refund/hold-release)?**
  Take `lock(1)` and status-guard the write
  (`updateMany({ where: { id, status } })`, bail on count 0). A capacity-only
  admission/status claim follows the per-lodge writer matrix instead; do not
  infer its tier from the fact that it changes a status column. Then register the
  site in `GLOBAL_LOCK_SITE_REGISTRY` with the counterpart it excludes — the
  guard fails by name until you do (`INV-LOCK-003`).
- **Adding a member-night writer?** It runs the guard, which self-takes the
  per-member lock; just make sure it calls `assertNoBookingMemberNightConflicts`
  inside the transaction after any per-lodge lock
  (`review-findings-contracts.test.ts` holds you to it).
- **Touching credit restoration?** The exactly-once guarantee is structural
  (`restoredFromBookingId` unique, #1636); keep the status-guarded claim as the
  primary single-flight and do not remove the unique key.
- **Touching group settlement?** Every settlement-status transition
  (settle/reap/fail/refund/organiser-cancel) must stay on `lock(1)` so they all
  serialise; only the per-child capacity *claim* (`commitChildrenToConfirmed`)
  uses per-lodge locks.
- **Serialising a sequence of PROVIDER calls?** Do not reach for an advisory
  lock — it is transaction-scoped, and holding a transaction open across a
  provider call is forbidden. Take a durable claim that commits first: a unique
  key where one exists (credit restore #1636, the membership-cancellation
  invoice credit #2400) or a status-guarded `updateMany`. A lost claim runs no
  side effect.
- **Composing two locks in one transaction?** Global `lock(1)` before any
  per-lodge lock; multiple same-family locks in sorted key order
  (`INV-LOCK-002`).
- **Writing a compensating transaction?** Give it explicit `maxWait`/`timeout`
  (never the interactive defaults — it runs under the contention that caused it),
  a bounded retry on P2028/P2034, and a guard so it can never throw past the
  handler. Map its failure to a real status (503 for contention) with copy that
  names the state, and if the uncompensated state is operator-only, write a
  `critical` audit row so it is searchable. `waitlist-confirm/route.ts` is the
  reference (#2623).
- **Bailing out of a `$transaction` callback?** Only `throw` rolls back;
  `return` COMMITS everything written so far. A `count === 0` guard that returns
  must sit above every write it does not want committed.
- **Deciding which client a read uses, or censusing that with a grep?**
  `INV-LOCK-004` is the rule: a read taken while a lock is held goes through the
  caller's transaction client. When you audit it, remember a transaction is
  opened **three** ways here and a scan keyed only on `prisma.$transaction(`
  under-reports. `withOptionalTransaction(callerTx, async (tx) → ...)`
  (`src/lib/db-transaction.ts`) either reuses a caller's `tx` or opens its own,
  so its callback body always runs inside a transaction while containing no
  opener itself → `modifyBookingBatch` and `createConfirmedBooking` both reach
  their locked work through it. And a transaction-scoped helper that merely
  *receives* a `tx` or `db` parameter contains no opener at all, so a lexical
  scan cannot see it either; `applyLifecycleTransitions`,
  `calculateModificationSettlementOptions` and `calculateModificationChangeFee`
  are that shape. #3110's census read two sites short until the first was
  accounted for and three short until the second was.
  `cancellation-policy-client-contract.test.ts` covers both, without an
  allowlist, and is the model to copy rather than a grep.
- **Writing raw SQL for a row lock?** Take it with `$executeRaw` on a statement
  that selects a constant, then read what you need through the Prisma model
  under that lock (#2289). Never type a `$queryRaw` result and read it: the
  generic is an unchecked cast and a column that does not exist arrives
  `undefined`, not as an error. If a statement genuinely cannot be a model read,
  validate its rows with `decodeRawRows` (`src/lib/raw-sql-rows.ts`).

## The Xero account mapping save takes the config-import key (#5391)

Opening Credits never shares its Xero account with another mapped role (#4988).
That rule is a check over every `XeroAccountMapping` row followed by writes to
some of them, and no unique index can carry it: the conflict is between two
different keys' effective codes, one of which may be an unset key's default. Two
writers create and change these rows: the Account Mapping screen's save
(`saveXeroAccountMappings`, `src/lib/xero-account-mapping-save.ts`, behind
`PUT /api/admin/xero/account-mappings`) and the configuration import's Xero
category. Before #5391 the save checked and wrote with no transaction, so two
saves at once, or a save beside an import, could each pass on the rows they read
and both land.

The save now runs its writes in one transaction that first takes
`acquireConfigImportLock(tx)`, re-reads every row through that transaction, and
writes only if the rows still pass:

- **Tier (`INV-LOCK-001`).** The narrow config-import key, not `lock(1)`: the
  save reads and writes no booking, capacity or money row, and its only
  counterparts are another save and the import, which already holds this key
  from before its in-lock re-plan (which runs the same shared-account rule on
  rows read through its own transaction) to its commit.
- **Order (`INV-LOCK-002`).** The save takes this key first and takes no other
  advisory key, so it adds no edge to the import's order (config-import, then
  policy-set, lodge and fee-schedule keys). It holds the key for one read and a
  few upserts, with no provider call inside.
- **Registration (`INV-LOCK-003`).** The save calls the helper, so the key is
  still minted at one raw site (`config-transfer-lock.ts`, unchanged in
  `SCOPED_ADVISORY_LOCK_INVENTORY`). The route's own test pins the order of the
  lock, the re-read and the writes.
- **What runs outside the lock (`INV-LOCK-004`).** The account check reads the
  stored chart through the module client, or asks Xero for one when it is
  stale (#5235 review), the expense refunds check may ask Xero for its tax
  rates, and so may the Exempt prerequisite, so all of them run before the
  transaction opens. Which codes a save sets or changes decides both, so inside
  the lock the save also compares the stored code of every key it writes with
  what the first read saw, and refuses with a 409 the officer can retry if one
  moved. A refused save writes nothing.

The save opens its transaction with Prisma's default budget. A save that waits
longer than that behind a long import fails without writing; since the #5235
review it answers that (`isTransactionContention`, P2028 or P2034) with a 409
asking the officer to try again, not a 500.

`xero-account-mapping-save-race.realdb.test.ts` proves on real PostgreSQL that of
two queued saves that would share an account between them exactly one is
written, and that a save waiting behind a holder of the key is refused on the
rows that holder committed. Counterparts reconciled: #4988 and #5150 (the
shared-account rule and its import findings), #5248 (the import's category
keys, taken after this one), #5190 (the post-import clear-up, which runs after
the import's transaction and never nests this key) and #5400 (the route's body
parsing). No open pull request in the pre-edit public GitHub query touched the
save, the config-import key or the import's Xero category.

## Xero inbound cycle run claim (#4432)

Scheduled and whole-club manual inbound syncs share one database-held claim
through `runXeroCronTaskList` and
`withCronRunClaim(XERO_CRON_JOB_NAMES.inbound, ...)` (recorded as
`xero-inbound-reconcile`). The HTTP cron and standalone
mirror participate too. A competing cron or manual caller reports “A sync is
already running” and performs no provider or domain work.

The Xero webhook's after-response kick takes the same claim through
`runXeroWebhookInboundKick` (#4922): one attempt on one short dedicated
connection, no retry, and no `CronRun` row, so webhook traffic never shows in
cron health. A burst of deliveries opens a burst of these short connections
outside Prisma's pool. Holding it, the kick runs
the whole cycle with its smaller batch bounds. Finding it held, the kick still
applies stored events, each claimed row by row, so a webhook during a long
scheduled run is not left for the next cycle. It never runs the contact,
membership or invoice reconciliations or the deleted-payment re-check; the
holder runs those. Every production caller of
`runXeroInboundReconciliationCycle` goes through `src/lib/xero-cron-runner.ts`,
checked by `xero-inbound-cycle-caller-census.test.ts`; counting the claim site
alone could not see the webhook's unclaimed kick.

The claim is the session advisory key
`hashtext('cron-run-claim'), hashtext(jobName)`, acquired fail-fast on a dedicated
`pg.Client` connection, never borrowed from Prisma's pool. There is no open
transaction during provider work. Closing the dedicated connection in `finally`
releases the claim on success and failure; PostgreSQL also releases it when a
holder dies or the connection closes. TCP keepalive detects a lost peer. There
is no lease expiry that could admit a second live cycle. A connection error
fails the holder closed at the next task boundary and at completion.

This outer coordination key takes no domain tier (`INV-LOCK-001`), is acquired
before any existing writer runs, and is never taken from inside a domain
transaction (`INV-LOCK-002`). The existing writers' global → lodge → member
order is unchanged. The explicit session-key inventory in
`advisory-lock-guard.test.ts` registers this exception (`INV-LOCK-003`); domain
locks remain transaction-scoped. Real PostgreSQL tests exercise the scheduler,
manual and webhook entry points and a dead connection's recovery.

Drain the previous release's scheduler at rollout: old code cannot participate
in a claim added by this release. The additive migration leaves its reads and
writes compatible. Counterparts reconciled: #4539 (alert retry before inbound),
#4536 and #4443 (outcome ownership), #4505 (provider fakes), #4384 and #4406
(receipt routing), #4471 and #4372 (monotone outcomes), #4424 (note cover),
and #4501 (lane coordination only). No open Xero PR appeared in the pre-edit
public GitHub query. Scoped sync invokes the inbound handlers directly, without
advancing the club cursors or taking a whole-cycle claim.

## Reauthentication challenge (#4616)

Consuming a `SessionReauthChallenge` is one `updateMany` whose `where` requires
`consumedAt` null, that member, the keyed token hash and an unexpired row
(`consumeSessionReauthChallenge` in `src/lib/session-reauth.ts`). Two
concurrent consumers of one token: PostgreSQL updates one row and the other
matches nothing. No advisory lock and no `FOR UPDATE`, so the lock inventory
is unchanged (`INV-LOCK-001`, `INV-LOCK-003`). Order is a single row claim,
not the global → lodge → member tiers (`INV-LOCK-002`).

The password proof reuses `claimPasswordAttempt` (`INV-AUTH-003`) and takes no
new lock. The authenticator proof reuses the existing two-factor failure
counter. Counterparts reconciled: the two-factor session challenge (a
delete-and-count claim, also no advisory lock) and the per-account password
throttle (#4609). `session-reauth.realdb.test.ts` proves one of two concurrent
consumes succeeds.

## Authenticator code step claim and the failure count (#5610)

Accepting an authenticator code is one `updateMany` on the member row
(`claimStoredTotpCode` in `src/lib/two-factor.ts`, `INV-AUTH-014`) whose
`where` requires that member, the stored secret it read,
`totpLastAcceptedStep` null or lower than the code's step, and no
`twoFactorLockedUntil` in force at the instant the code was matched, and which
sets the step. A lock written by another request after the route's own
lockout check (an earlier read) is therefore seen by the claim: a correct code
queued behind that write is refused and the lock stays. The emailed-code and
recovery-code claims (`verifyTwoFactorEmailCode`, `consumeRecoveryCode`) carry
the same condition, `memberNotLockedOutAt` in `two-factor-lockout.ts`, as a
relation filter on the member inside their own `updateMany` on their own
tables. That reads the lock as committed when the claim runs: it takes no row
lock on the member, so a lock write still in flight at that instant is not
waited for. Passkey verification carries no lock condition (an assertion is a
signature, not a guessable code); its route's lockout check refuses it. Two requests with one code: PostgreSQL updates the row for one; the
other waits on the row, re-checks the guard against the committed step,
matches nothing and is refused, having written nothing and minted no
challenge. No advisory lock, no transaction and no `FOR UPDATE`, so the lock
inventory is unchanged (`INV-LOCK-001`, `INV-LOCK-003`); a single row claim,
not the global → lodge → member tiers (`INV-LOCK-002`).

A refused claim then records a two-factor failure through
`recordTwoFactorFailure` (`src/lib/two-factor-lockout.ts`), which is also a set
of single-row statements with no lock: a database-side `increment` that returns the new count, so failed
attempts recorded at the same moment are each counted; at the ceiling, one
`updateMany` guarded on the count still being at the ceiling and on no later
lock being stored sets the lock and resets the counter. Of several failures
over the ceiling the first such write wins and the rest report its lock; a
later stored lock is kept and the counter reset beside it, by a write guarded
on that lock ending no earlier than this call's, so the counter is never reset
with no lock; a successful proof (`clearTwoFactorLockout`) landing between the
count and the lock leaves no lock, and failures counted after it count afresh
(the failure that takes the count back to the ceiling locks). Counterparts reconciled:
the enrolment write and every clear of the secret set the step in the member
update each already makes (enrolment, officer reset, erasure, retention
anonymisation), and a claim that read the secret before that update is refused
by its secret guard; the data-key re-wrap's guarded
`updateMany` on `totpSecret` leaves the step, and a claim that reads the old
ciphertext loses to it and is refused. `two-factor-totp-single-use.realdb.test.ts`
queues two claims of one code on the row and proves exactly one is accepted,
queues failures on the row and proves each is counted and the ceiling locks
once, and queues a correct claim behind a write of the lock and proves it is
refused.
