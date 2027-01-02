# Member money ledger — design

Audience: Developer, Agent. The opening section also explains the proposal for
an operator. Canonical home: [contributor documentation](../contributors/README.md).

## 1. Purpose, authority and scope

Members should have one explainable answer to what they owe and what the club
owes them. This design for [#4461](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4461)
extends the [booking ledger](booking-ledger.md) into a balanced journal for all
member money. It changes no code, schema, migration, money policy or deployed
behaviour. Implementation children below are proposals for owner approval;
none is filed by this document.

The settled contract is all member money, optional Xero and two-way sync.
Individual Xero and payment fixes no longer wait for the ledger switch
([section 11](#11-proposed-children-in-shipping-order), #4898). Sources are the owner
records on [#4450](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4450)
and [#4461's bank-transfer decision](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4461#issuecomment-6415213385).
Without Xero, the app shows configured club bank details and a unique payment
reference; a finance officer records the receipt. With Xero connected, its
receipt can enter through the same journal command. Bank reconciliation,
sending accounting statements and invoices, GST returns, expenses, payroll and
profit-and-loss stay in Xero. The app still supplies its booking confirmations,
payment instructions and member money views. Later owner decision (#5066,
15 Nov 2026): only while the club's Xero module is off, the booking page also
offers a booking invoice the app generates from the booking; with Xero on, the
invoice is Xero's own.

This extends #3527/#3532; it does not discard their posted history. The 27 Oct
scope decision supersedes D-3532-4's bookings-only limit, while subscription
charge snapshots remain immutable (`INV-MONEY-008`). D-3532-1's whole-history
proof, D-3532-2's eventual column removal and D-3532-3's charge descriptions
remain. The [#3584 blueprint](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3584#issuecomment-5985615635)
remains the reader contract: reversible surface changes, unchanged template
pins, instrument-sourced payable asks, preserved history anchors, officer-only
verdicts and explicit approval for changed figures. Recommendations in its
question list are not decisions. Its latest recorded production proof is still
[gate closed](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3584#issuecomment-6405174317);
this design neither opens that gate nor authorises production access.

The alternatives already rejected on #4461 remain rejected: making Xero
read-only would prevent the treasurer's chosen workflow; building a full
accounting package would exceed the scope. Another set of guarded totals would
retain the drift. Instead each economic event posts once, corrections reverse
and re-post, and both systems render or ingest those identified facts.

The design preserves the exact refund-answer and failed-refund decisions on
[#4361](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4361#issuecomment-6390676570)
and its [coding, locked-period and void decisions](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4361#issuecomment-6391255474).
It also preserves [#4219's outside-spend and automatic-email decisions](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4219#issuecomment-6265621107).
No cancellation tier, fee exemption, credit election, refund entitlement or
collection policy changes here. Genuine choices appear in section 10.

## 2. Accounts and settings

The books balance even when no accounting provider is connected. Internal
account identities are stable enums; Xero codes are deployment settings, never
identities or hard-coded club policy. Dr increases assets/expenses; Cr increases
liabilities/revenue. A correction swaps the original entry's debits and credits.

| Internal account | Normal side and purpose | Xero mapping in settings |
| --- | --- | --- |
| `MEMBER_RECEIVABLE` | Dr; charges less settlements, per debtor and obligation | Proposed `memberReceivable`: Xero system receivables control, implemented through invoices/allocations rather than a direct journal to a system account |
| `STRIPE_CLEARING` | Dr; gross captures less refunds, fees and payouts | Existing `stripeBankAccount` (BANK); do not substitute the club bank account |
| `BANK` | Dr; member receipts and completed bank hand-backs, per configured bank | Proposed `memberReceiptsBankAccount` (BANK); reuse `bankTransferRefundAccount` for outbound bank refunds when configured |
| `CASH` | Dr; officer-evidenced cash receipts | Proposed `memberCashAccount` (ASSET); explicit clearing/cash account |
| `MEMBER_CREDIT` | Cr; spendable liability, per member, funding lot and origin | Proposed `memberCreditLiability` (LIABILITY); Xero adapter uses credit notes and allocations with a documented control-account bridge |
| `REFUND_PAYABLE` | Cr; club owes an exact refund obligation, not yet paid | Proposed `memberRefundPayable` (LIABILITY); outstanding refund documents/bridge, never a bank payment without evidence |
| `BOOKING_REVENUE` | Cr; sold guest-nights, with lodge and rate dimensions | Existing `hutFeesIncome`; negative booking adjustments are sent to `hutFeeRefunds`, which may be a revenue or an expense account (#5235), and stay `BOOKING_REVENUE` either way (#5566) |
| `SUBSCRIPTION_REVENUE` | Cr; immutable subscription components | Existing `subscriptionIncome`, with the charge's frozen per-component overrides |
| `JOINING_FEE_REVENUE` | Cr; type-driven joining fees | Proposed `joiningFeeIncome` (REVENUE); preserve existing joining-fee item account resolution |
| `FEE_REVENUE` | Cr; change, cancellation and other configured member fees, separately categorised | Proposed `memberFeesIncome` (REVENUE), registered fallback to `hutFeesIncome` for existing booking fees |
| `GST_PAYABLE` | Cr; tax component, reversed with its original charge | Proposed `memberGstPayable`: Xero system tax control via tax-coded documents, not a direct system-account write |
| `STRIPE_FEES` | Dr; actual provider fee, never netted from a member receipt | Existing `stripeFees` (EXPENSE); pending mapping holds export, not local capture posting |
| `INPUT_GST` | Dr; the GST Stripe charges on its fee, when the club posts that tax separately from the fee. Never member GST (`GST_PAYABLE`) | `stripeFeeInputGst` (a liability, or a current asset). Used only when `feeTaxTreatment` is `INPUT_GST` and the fee's own date is in a GST-registered period. Pending mapping holds export, not the local posting |
| `GOODWILL` | Dr; approved discretionary credit/write-off | Existing `goodwillWriteOffs`, including its registered `hutFeeRefunds` fallback |
| `EXTERNAL_CONTROL` | Either; explained member-credit use on Xero-only business outside the app | Proposed `memberExternalControl` (configured clearing account); imported source references make each amount accountable without importing general accounting |
| `OPENING_CONTROL` | Either; evidenced historical opening amounts where full reconstruction is unavailable | Proposed `memberOpeningControl` (clearing/equity account chosen by Finance); never used to plug an unexplained difference |

Mapping means the adapter can explain how an internal account reaches Xero,
not that every internal leg becomes a Xero manual-journal line. Xero owns its
receivables and tax control accounts. Credit notes can affect Xero receivables
where the app carries a credit liability: the adapter's control bridge must
prove equality of the combined member position, and must not create both a
credit note and another credit for the same liability. System-account mappings
are validated against the provider's chart; user-selectable mappings enforce
account class/type. An item must resolve to the frozen account and tax treatment
or export conflicts visibly. No guessed account code is sent.

The internal account is a leg's only economic classification; a mapping names
where a document line is sent, never what the money is (#5566). The provider
account's class can differ from the internal account's: a club may map
`hutFeeRefunds` to an expense account, and a removed night or an edit's credit
note is still a `BOOKING_REVENUE` reduction with its tax split, covered as
`BOOKING_REVENUE` on its manifest. A manifest's coverage rows carry the
economic account and its frozen mapping's `lineCodes` the provider accounts as
sent, side by side and never translated. No reader derives an internal account,
side or tax treatment from a provider code or class, and remapping re-codes only
later renders: posted legs, manifests and coverage are not re-categorised.

Extend the existing registry in `src/lib/xero-account-mapping-keys.ts`; its
settings, resolver, API, defaults and warnings stay one source (`INV-SSOT-001`,
`INV-INT-021`). New keys above are proposals, not implemented settings: M1
names them once in `PROPOSED_MEMBER_MONEY_MAPPING_KEYS` (`member-money-proposed-mapping-keys.ts`), outside every list the
registry derives, and each key is registered as a setting, with its account
class, while-unset behaviour and setup-screen copy, by the step that first
reads it, in the same change that removes it from that list. With
Xero disabled no code mapping is required. Connecting it later validates the
mappings and creates an export baseline; existing invoices and notes are adopted
by exact identity and coverage before any missing document is rendered. History
already in Xero is never invoiced again. An unset new mapping leaves affected
exports visibly pending; the existing bank-refund unset behaviour remains an
unsettled note, never a payment from Stripe. A mapping change affects future
render plans; replay uses its frozen mapping version.

Tax is recorded in integer cents with the charge: gross = net + tax, and
reversal uses those exact cents, tax code and coding version. In the journal a
taxed revenue leg posts its net cents, and the batch's `GST_PAYABLE` legs carry
the tax on the same side (`INV-MONEY-041`). Use the existing
money boundary helpers (`INV-MONEY-001`, `INV-MONEY-003`); do not calculate tax
with new floating-point arithmetic. Preserve current inclusive tax treatment
and subscription component rounding. Section 10 asks how the journal's tax and
recognition settings should cover clubs with different accounting policies.

M3a ([#4626](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4626))
delivered D3's setting and split; [#4632](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4632)
made every fresh revenue leg resolve it the same way Xero's own documents do.
`ClubTaxSettings` is a schedule of dated periods — GST registration, the rate
in basis points and the Xero tax type each applies from — with one writer
behind Full Admin (`club-tax-settings-write.ts`) that never changes a charge's
treatment: a change to today's treatment starts in the future, and a past one
covers only dates no charge anchors in (ALP-757). With no row beyond the
baseline, the club is registered at 1500 basis points from 1 October 2010,
which is the GST-inclusive 15% treatment the Xero documents already render.
`splitTaxInclusiveGross` derives tax = round-half-up(gross × rate ÷ (10000 +
rate)) and net = gross − tax, in integer arithmetic only. An unregistered club
posts revenue with no tax fields and no GST leg. Each fresh split takes the
period in force on its own charge's anchor date — a booking's creation date
(a group place's organiser's booking's), the one definition its Xero documents
also read (`booking-tax-anchor.ts`) — never the
date it posts, so a booking keeps the treatment it was made under for its
whole life (owner decision A). A date the schedule does not cover refuses only
a revenue leg that needs a fresh split; a receipt, a refund, a correction or a
zero event posts as usual. A correction never re-splits at today's rate: it
repeats the split its component was posted with (section 3).

## 3. Journal model and enforcement

A posted event is an indivisible, balanced batch. The following are proposed
records and constraints, not a Prisma schema to apply in this documentation PR.

| Record | Contract |
| --- | --- |
| `MemberMoneyEvent` | Immutable kind enum, origin enum, source kind/identity/version, deterministic event key, payload hash, actor, reason, effective instant and club civil date and recording time; links a journal batch, including explicit zero-money events |
| `MemberMoneyJournal` | One immutable header per event/batch, currency, policy/coding version, expected line, obligation and application counts, creating transaction and cluster, and optional unique reversal target; no editable draft or balance column |
| `MemberMoneyLine` | Header, account enum, Dr/Cr enum, positive integer cents, debtor (a member or an organisation, never both), obligation, booking/lodge where applicable, credit lot, charge/refund identity, original posting reference, tax and frozen descriptive evidence |
| `MemberMoneyObligation` | Exact charge/refund identity and source, its debtor, immutable face terms; settlements and reductions refer to it explicitly; remaining amount is derived |
| `MemberMoneyApplication` | Immutable attribution of a receipt/refund/credit to an obligation, amount, and optional unique reversal target; no timing/amount heuristic |
| `MemberMoneySourceLink` | Durable link from existing booking line, credit row, subscription component, capture, refund or Xero fact to the event; unique per source fact, not per coincident amount |
| Export manifest | Immutable render revision, payload hash, frozen mapping and exact posting/application coverage identities; retries preserve this evidence |
| Inbox, object head and export delivery | Mutable delivery/workflow records with enum statuses and guarded claims; contain no authoritative money balance; delivery attempts refer to an immutable manifest |

One batch can have several obligations and members, as for a group receipt, but
its debits equal its credits **per currency**. Currency is the club's configured
currency, not an FX feature. Cross-currency provider facts conflict; no silent
conversion. Member-credit transfers cannot change the debtor implicitly. A group
records one cash receipt and exact applications to child obligations; it never
records that full receipt on each child. Family subscription coverage similarly
names one debtor and several covered members, not several copies of revenue.

`BookingLedgerLine` remains the booking event evidence and compatibility view.
Existing line ids, reversal chains, posting keys, night prices, names and
`BookingModification.priceLines` survive. A bridge maps every existing line to
its journal event and legs. When an event is eligible for both representations,
the command writes them in one transaction until booking readers move. R01's
pre-payment payable obligation initially exists only in the new journal:
`INV-MONEY-032`/`033` still fence legacy charge lines at confirmation. At that
later confirmation, the compatibility lines link to the already-posted charge
components; they create no second journal charge. Edits before confirmation
update the journal through R02 while the eventual legacy confirmation represents
the surviving charge. The bridge compares the same eligible population at each
stage, explicitly separating pending journal obligations from legacy confirmed
charges; it does not move legacy reader timing or waive unexplained differences.
Do not independently reprice either side or double-post cash because both a
booking line and a refund row name it.
The existing booking balance helper becomes a projection of these same economic
facts; the bridge proves its charge/settlement/adjustment signs agree. Once
there are no old readers or writers, compatibility posting can retire; posted
legacy lines remain retained evidence.

### Database refusal and mandatory posting

A failed posting rolls back the business event as well. Extend #4453's
least-privilege provisioning to every new immutable money table: the application
has INSERT/SELECT only, no UPDATE, DELETE, TRUNCATE, ownership, role escalation,
mutable view or privileged routine escape. Migration and operator roles remain
separate; the audit-retention connection gains no money-table rights. Verify
the effective grants at rollout: #4453 is opt-in, so merely merging its code is
not proof a deployment uses the restricted role.

Use CHECKs for positive integer cents and valid line shape, enum domains,
unique event/source/reversal keys, and deferred constraint triggers for
cross-row balance. A journal header records its creating transaction identity;
line inserts must belong to that same transaction. A later INSERT into an old
batch is refused, closing the hole that INSERT-only grants alone leave open.
At commit, every header must have its declared complete line set, balanced
accounts, valid tax split and consistent currency. A non-zero event has at least
two legs; an explicit zero event has no legs. Partial batches cannot commit.
An exact reversal copies all original legs with Dr/Cr swapped, references that
batch uniquely, and cannot be reversed twice; a new correction event follows.

During expansion legacy source records may lack links. For each migrated
writer cohort, durable source events require a non-null journal reference and
a deferred database check verifies the event kind and amount against its
complete batch. Mandatory links become universal after backfill and old-worker
drain; do not claim a nullable FK enforces universal posting. A durable refund
request before a provider call is an obligation/reservation, not a cash refund.
The later accepted cash fact, application, reversal if failed, compatibility
projection and outbox insert commit together. No caller may catch a refused
posting and commit its business mutation anyway.

On a replay, reserve the deterministic event key with conflict-do-nothing, read
the winner and require identical canonical payload/hash and source links. An
identical replay returns that complete batch. A reused key with different cents
or coding is a conflict, not a successful skip. No per-line skipping can leave
half a journal. Event keys include source event/attempt identity and revision;
they never use wall-clock arrival time, equal amounts or array position.

Foreign keys from posted records use RESTRICT for financial parents and stable
identities, without update cascades or set-null rewrites. #4453 protected booking
and lodge ids, but [#4482](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4482)
showed that parent DELETE could still erase legacy booking lines. M2
([#4514](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4514)) delivered
D1: every key a legacy line or a journal row holds, a credit row's booking
links and a group settlement's group are RESTRICT both ways (`INV-MONEY-043`), so
no referential action reaches a posted row, and the database refuses to delete a
booking that financial history names.
Personal-data erasure must use the retention design; it cannot erase economic
postings by deleting their parent.

**What a posted row retains.** A booking, a lodge, a reversed line and the
journal's own parents are keys, so their rows outlive the posting: a booking
with money is soft-deleted or left as it is, never hard-deleted. A debtor
(member or organisation), the acting officer and a guest strand are retained
identity strings, not keys. They survive an anonymisation (#4457 keeps stable
ids) and a merge (D4); member hard delete, for a record added in error, refuses
a member the journal names as debtor. Guest names copied onto a line follow the
retention schedule, which keeps them as financial evidence.

### Module boundary and transactions

Callers express a business event through a small public API. Proposed
`src/lib/member-money/index.ts` exposes typed commands, read projections and
transaction participants; `internal/` owns posting, key construction, account
rules, source linkage and stores. Provider adapters call commands with evidence,
never Prisma money delegates. Pure planning/ownership modules import no database
or provider client. Routes, cron and admin code cannot import internal stores.

An error-level import rule allows money-writer Prisma access only inside this
boundary and refuses deep imports, re-export bypasses, dynamic imports and raw
SQL escapes elsewhere. Existing writers are named, temporary migration
exceptions removed cohort by cohort. Shared Prisma transaction access is not
itself a capability boundary: restricted delegates/typed participants keep money
tables out of caller clients, and an AST census covers delegate and SQL writes.
Tests exercise the real import rule with prohibited examples and mutation probes;
the database balance/refusal tests cover what lint cannot prove (`INV-SSOT-004`).

M3a ([#4626](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4626))
delivered the posting command. `postMemberMoneyEvent(tx, context, plan)` takes
a context that only `resolveMemberMoneyPostingContext` can make, before the
transaction. It holds the club date from the club-time kernel, the currency by
the rule card charges use (`stripeChargeCurrency`), the policy and coding
versions and the tax treatment. Its `effectiveAt` is the source fact's own
instant, never the processing clock. The plan is CHARGE, ADJUSTMENT or ZERO,
and its event key comes only from `memberMoneyEventKeys` in `internal/keys.ts`.
The builder refuses an unbalanced or ill-shaped plan before any read or write.
That includes an obligation whose face is not the receivable (charge) or
refund-payable (refund) its legs post. Revenue legs give their gross cents, and
only the builder splits tax out of them. A debit revenue leg is a correction of
a posted component, named by `chargeIdentity`. It must take the whole live
component and repeats the component's posted split. A partial reduction is the
whole component corrected plus a fresh charge for what remains, so no split is
ever apportioned. A component is one revenue account and one `chargeIdentity`
across the whole journal, not per booking, so the identity must name its
booking (the legacy component keys do). Every leg of a component must name the
same booking and lodge, and so must its correction. Once a component is fully
corrected, the remainder charge may reuse its identity, even at a new rate:
only a tax code that still carries money counts. A component carrying money
under two codes at once cannot be corrected this way. A correction, an exact
reversal of a journal that posted revenue, and a fresh charge of a component
that already has legs depend on live component state until commit, so the
caller must hold `lock(1)` (`INV-LOCK-001`); the store refuses otherwise. A reversal is also refused once a component it would undo
has changed since. The payload hash covers the economics, not the reason or
actor. The store, `internal/store.ts`, is the one writer of these tables. It
looks up a replay first, then completes corrections, then writes in the order
the foreign keys need. `reverseMemberMoneyJournal` posts the exact whole-batch
reversal under the journal's own key, so a retry replays. Outside the store a
journal delegate is only ever read (`member-money-journal-writer-census.test.ts`).
M4a (#4691) added applications, exact reversals and conservation checks. M4b
(#4516) uses them for receipts through `postBookingReceipts`, and M4c for card
refunds: R05 at the doors, a reservation before each slice, R12/R13 in the one
cash writer and a "Paid another way" close's R14 (section 10).

M3b ([#4627](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4627))
wired the booking doors, through the boundary's server-only `./doors` entry; the
census admits exactly those callers. Each legacy chokepoint (confirmation, R01,
group-settled children included; modification, R02/R03; review close, R21;
cancellation, R04) calls `postBookingLedgerJournal` after its legacy write, in
the same transaction, with a context the door resolved before it opened. The
adapter reads back the lines the door just wrote and maps each to a component by
`journalComponentOfLegacyLine`, so nothing is re-priced. Every night, the signed
promotion, any agreed adjustment and a cancellation's kept fee fold into one
booking charge component, `booking:<id>:charge`, whose gross is what those live
lines add up to; each change fee is a component of its own (R03), keyed by its
legacy posting key. A later event corrects a whole component and charges the
remainder. A component a reduction would take below zero draws what it lacks
from the booking's other live components, symmetrically: a review give-back
larger than the charge draws on the change fees, and a later cancellation that
reverses such a fee draws it back from the charge. Only a negative total across
the booking's components is refused, since the legacy ledger promises no more.
Each line with money is bridged by its own receivable leg; a zero-cent line has
no leg to carry it and is not linked. The debtor is the booking's owner, member
or organisation, read after the adapter takes the booking's row lock. A
booking's first confirmation always posts R01, as an explicit ZERO event when it
carries no money (every line $0, or a legacy plan that wrote none): R01 is what
puts the booking in the journal's population. R01 opens the booking's one CHARGE
obligation; later movements are attributed by booking until M4's applications.
Only a booking whose R01 is in the journal posts later events, since one
confirmed before M3b is M9's to back-post whole, and an event already posted is
a no-op. A review closure is keyed by its task and the first line it writes, so
a reopened task's second closure is an event of its own. A tax setting the door
could not read refuses only a batch that needs a fresh split. Member merge posts
D4's transfer (section 10). The booking-ledger back-post is a legacy writer too:
for a booking whose R01 is in the journal it posts the lines it fills in (a
door's logged gap, its confirmation's included) as one R26 batch, named by the
first line it writes; for any other booking it posts nothing.

The journal posts in the currency card charges use. A club whose stored
currency no card can be charged in, a state the product tolerates (#3567 D3),
has an inactive journal: `bookingJournalInactiveReason` decides it before each
door's transaction, the door proceeds and posts nothing, exactly as for a
booking confirmed before M3b, the condition is logged once, and the census
reports `JOURNAL_INACTIVE` until the currency is fixed. This is a decision taken
before the transaction, never a refused posting caught after it. It heals
itself once the currency is fixed: the next event on a booking whose R01 is in
the journal first posts every money line written meanwhile as one R26 gap-fill
batch, so it never plans against stale components; the back-post does the same
for every booking, and posts the R01 a journal-era booking confirmed meanwhile
lacks. Member merge refuses while the journal is inactive, since a skipped D4
transfer could not be posted later. The census
also raises `CONFIRMED_WITHOUT_R01` for a booking created after the journal's
first R01 and confirmed on the ledger without one; a booking created before
that and confirmed after cannot be told from one confirmed before M3b, which is
a stated limit. Its `JOURNAL` identity compares each booking's total, not
component by component, because the rebalancing above legitimately moves money
between a booking's components.

M3c ([#4628](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4628))
posts a bank-transfer booking's charge at its binding moment: internet-banking
create, switch to internet banking, and both school pay-on-account paths, each
inside its `lock(1)` and lodge-key transaction. No legacy line exists yet, so
the door's legacy side plans, without writing, the lines its confirmation would
post (`planConfirmationPostings`, the plan the confirmation itself writes), and
the journal maps them to components by the one rule; nothing is re-priced. R01
keeps the confirmation's key and records the source version `binding`. Until
the legacy confirmation, an edit or a cancellation re-states that pending charge
from the same planners (the cancellation planner runs over the planned lines),
so a writer that moved the price without posting is absorbed by the next event,
never compounded. The booking's first legacy lines, whichever door writes them,
are linked to the binding R01 by source links appended to its sealed batch,
with postings naming its receivable leg, as section 3 allows; no second charge
posts. If they add up to other than the journal carries, one `charge-restatement`
batch re-states the journal to them first, and the door logs it. The Xero
"invoice paid" receipt now posts the confirmation's lines too, as the settle
does. Report v2 (`JOURNAL_PENDING`) compares a pending charge with the booking's
final price plus its recorded fees, or what a cancellation kept. A census
classifies every booking write that sets PAID or CANCELLED as posting or not
a sale. A $0 or credit-covered create and the pay step's credit settle post
their confirmation in their own transaction (#4660), as do the zero-price
confirm-draft, waitlist, pending-guest, cron and force-confirm doors (#4738).

Use the existing lock classification, never a new generic journal advisory key.
Settlement/lifecycle commands take global `lock(1)` under `INV-LOCK-001`; capacity
composition adds sorted lodge keys from `acquireLodgeCapacityLock`, then member
keys. Credit-only adjustments keep the member-credit tier; #4219 applied-credit
release takes global then member, while free-lot #4270 mirroring takes member
only. `INV-LOCK-002` fixes order and key minting; `INV-LOCK-003` requires registry
updates. Re-read mutable inputs after locks and win a status/version-guarded
claim before side effects. Provider calls stay outside the transaction.

For new inbound settlement and export-result recording, use one order: applicable
advisory tiers, mutable business/payment rows, object-head rows in sorted order,
then export/link rows. Do not lock immutable lines (`SELECT FOR UPDATE` requires
UPDATE privilege). Credit-only object processing never later escalates to a
global-key command: defer it and restart with the required tiers. The inbound
void and outbound completion both use this order, replacing the legacy
link-first/Payment-first inversion. Old writers must drain before the new order
is enabled. Each writer child reconciles open PRs and the last ten merged PRs
for its subsystem, registers participants, and proves its races on PostgreSQL;
this documentation PR introduces no transaction or lock site.

## 4. Posting rules for today's money events

The event records what happened; a document does not prove money moved. In this
table `AR` means `MEMBER_RECEIVABLE`, `Credit` means `MEMBER_CREDIT`, and `RP`
means `REFUND_PAYABLE`. Each slash-separated revenue/tax leg uses the original
frozen cents, not today's rates. All amounts below are integer cents. Source
modules identify today's doors; their future writes converge on section 3's API.

| Rule | Event and current source | Balanced posting and exact attribution |
| --- | --- | --- |
| R01 | Booking priced and committed as a payable obligation; `booking-create`, request approval, draft/waitlist confirmation, group children | Dr AR, Cr booking revenue/GST for priced nights plus the signed promotion once, reusing the existing confirmation planner's arithmetic. Today's `discountCents` projects that promotion; it is not a second reduction. A separate group-discount leg requires an independently evidenced component. Post when a binding payable obligation is issued, before its bank-transfer invoice; a draft/quote/unused hold is not a sale. Keep current capacity/confirmation timing through section 3's bridge. Later settlement never charges those nights again. |
| R02 | Date, guest, party, rate, whole-lodge or promotion edit; modification services and `BookingModification.priceLines` | Reverse affected live charge components, then post their exact replacements through R01. Promotion reductions Dr revenue/GST, Cr AR; price-raising promotions reverse that direction. Preserve per-code and per-night evidence. Non-refundable policy-retained edit amounts are explicit retained-charge components, not unexplained negative debt. |
| R03 | Change fee; `booking-modify-settlement` | Dr AR, Cr fee revenue/GST, keyed to the modification's fee component. One fee has one document-coverage identity, regardless of primary/supplementary invoice replacement. No second fee when an ask is replaced. |
| R04 | Paid/unpaid cancellation, hold expiry, capacity cancellation; `booking-cancel`, `group-cancel`, payment cron | Reverse extinguished charge components; post the frozen policy's retained fee/charges, preserving non-refundable change fees without duplication. Only the approved policy's give-back creates an RP obligation (R05) or credit (R09). Unpaid invoice clearing reverses the charge, not a receipt. A pending partial-payment review preserves the recorded cash and its task; it never assumes full receipt or entitlement. |
| R05 | Refund entitlement from reduction, cancellation, appeal, review or duplicate/superseded capture; refund planners | After the price/retention decision, move the exact refundable negative AR to its own obligation: Dr AR, Cr RP. No bank/Stripe leg yet. An approved appeal posts its explicit additional concession against original revenue/tax or approved goodwill before this transfer. Reserve each refund attempt against this obligation so concurrent doors cannot both spend it. |
| R06 | Card capture, including additional payment; `payment-reconciliation`, `stripe-webhook-service`, recovery | Dr Stripe clearing, Cr AR for gross provider-evidenced capture, keyed to that capture. Applications name the obligation(s) collected. A Stripe fee is R16, never a smaller member receipt. A second instrument still records real cash and raises the existing conflict/refund workflow. A card capture row naming no Stripe intent (#5290) is keyed by its row, still in Stripe clearing, for the clearing report to match. |
| R07 | Bank receipt, partial/overpayment, manual payment in Xero; inbound invoice/payment reconciliation | Dr Bank, Cr AR for each identified payment object, with exact applications. Invoice `PAID`, amount due zero, or a credit-note allocation alone is not receipt evidence. Overpayment remains unapplied money due to the member until an explicit credit/refund decision; it is not revenue. Removing/voiding a Xero-owned payment reverses that receipt once, reopening its obligation. |
| R08 | Officer cash/off-Xero bank receipt and reversal; manual mark-paid, subscription manual payment | Dr Cash or Bank, Cr AR for the officer's audited receipt. Preserve existing eligibility, expected amount, covered-addition question and refusal rules. Split primary/additional applications, not the actual cash. An allowed reversal swaps exactly those receipt legs, restores the affected instrument state and posts no new charge. |
| R09 | Cancellation/reduction credited to account; `member-credit` and cancellation writers | Move the eligible give-back to the named funding lot: Dr AR (or RP if entitlement already moved there), Cr Credit. Never create both versions. Credit is a liability, not cash paid back. Cancellation tier determines the amount; original method does not choose a new policy. |
| R10 | Account credit applied, clamp give-back, election and tiered restoration; `member-credit`, credit-election and cancellation | Apply: Dr Credit, Cr AR, tied to lot and booking. Give-back: reverse the exact released application. Cancellation restore: Dr AR/RP, Cr Credit on the restore row's own new lot for only the frozen tier's restore, a `CREDIT_RESTORE` tagged `RESTORE` and linked to each applied row it restores (one restore per applied row, whatever its date). It is distinct from newly issued cancellation credit even on the same date; a partial restore is not a full reversal. Election/reservation without consumption has no money legs. |
| R11 | Approved manual account credit/debit; `AdminCreditAdjustmentRequest` approval | Credit grant: Dr Goodwill, Cr Credit once at approval, with requester, approver and reason. #5527 (builder in M5a, door in M5c): a credit of the member's own money is Dr the receiving bank or Stripe clearing account chosen on the request, Cr Credit, once at approval, matching the receive overpayment the app creates in Xero (`INV-PAY-174`); no income at the grant. Debit reverses identified grant legs or posts the approved write-down against its documented counterpart. No unapproved balancing adjustment or automatic debt write-off. Spending uses R10 and the same funding note or overpayment; it never grants again, and own money reaches income only through the invoice's sales mapping at R10. |
| R12 | Successful/accepted recorded card refund, from app or Stripe dashboard; `PaymentRefund` | Dr RP, Cr Stripe clearing for the exact recorded provider refund, linked to its obligation/application and attempt. A refund initiated but not yet recorded by Stripe is only a reservation. Retain today's provider-status predicate for counted refunds and reverse it if Stripe later fails it. A dashboard refund is recorded regardless of whether its answer is known; an unmatched amount is an unapplied member refund, never guessed onto a debt. |
| R13 | Card refund refused or failed later; recovery and Stripe events | Before a counted refund exists: release the reservation, no cash posting. After R12: reverse the actual cash batch once. An attributed refund reverses Dr Stripe clearing, Cr RP; an unmatched refund reverses Dr Stripe clearing, Cr unapplied AR. Reverse any intervening attribution/reclassification as well, so only an actually answered obligation reopens. Follow #4361's hold and exact-answer rules; no automatic re-send after a paid-another-way close. A Xero event cannot restore Stripe-refunded truth. |
| R14 | Bank hand-back, cash hand-back, refund request completion, paid-another-way full/part close; task resolution | Dr RP, Cr Bank/Cash for only the completed/evidenced transfer, with exact task, refund obligation and close-share identity. An unpaid credit note or task creation does not post this. A part close says what happens to the rest, as the officer chooses with no default (owner, 2 Nov 2026): the club keeps it, and a close-out clears it into a retained booking charge once; or it is still owed, and the obligation stays open for a later refund or close, which settles only that rest. |
| R15 | Group organiser settlement/refund; `group-settlement`, organiser child refund executor | M6a records one cash debit and credits each child's receivable for its frozen share. A later organiser invoice has its own bank receipt for each new cash row. Each credit collects only the child's remaining charge. Neither is another payment by the child. M6b funds each child's refund debt from that child's credit on the receipt that paid for the place ([M6b](#m6b-group-refunds-and-hand-backs)). |
| R16 | Stripe processing/refund fee and fee reversal; provider balance transaction | Dr Stripe fees, Cr Stripe clearing for actual fee evidence, one batch per balance transaction with a leg per fee component (M8 PR 2, `stripe-fee:<txn>`); a fee Stripe gives back posts the other way. Fee tax, if any, posts to Stripe fees, or to the input-GST account when `feeTaxTreatment` is `INPUT_GST` and the fee's own date falls in a GST-registered period (default, a missing row, and an unregistered period: Stripe fees). A club not registered for GST cannot record input GST here. An unreadable GST history refuses the fee only. Not the booking tax assumption. Pending fee discovery does not delay the gross receipt. |
| R17 | Stripe payout/return of payout affecting member clearing | Dr Bank, Cr Stripe clearing for the evidenced transfer, opposite on return. Not revenue or another member payment. Post only the transfer needed to reconcile this clearing subledger; general bank reconciliation remains in Xero. M8 PR 2 posts the whole paid payout as the lane's interim choice (8 Dec 2026), an open question for the owner, and that question gates turning the postings on. A payout posts only when it was created on or after the instant frozen the first time the postings are turned on; that instant does not move. Each is dated at Stripe's creation of the payout, not its bank arrival. |
| R18 | Subscription confirmation/approval billing, family invoice, annual components; membership billing | Dr AR to the frozen billing recipient, Cr subscription/component revenue/GST from immutable `MembershipSubscriptionChargeComponent` rows. Coverage does not multiply the charge. `NO_INVOICE`/exempt zero outcomes record explicit zero events. Receipt/reversal is R07/R08, not a new subscription charge. Joining fees use R19. |
| R19 | Joining fee or configured member fee due; nomination/fee invoice worker | Dr AR, Cr joining-fee or fee revenue/GST, from the authoritative fee resolution and unique charge identity. Preserve type/tier, exemptions and existing member-unique joining-fee reference/adoption rules. A retry cannot resolve a new fee and bill it again. |
| R20 | Membership cancellation/unpaid subscription void or approved charge correction | Reverse only the waived/unpaid charge components under the existing cancellation decision. Paid money is retained unless existing policy explicitly refunds it; any approved refund follows R05/R09/R12/R14. A Xero void of the invoice alone is a document fact and a task for an app-owned charge, not permission to waive it. Subscription paid-up/access policy stays in its own resolver. |
| R21 | Legacy financial review close, agreed adjustment, price rebase or dismissal | Use the booking-grain stand-in/rebase rules in booking-ledger section 5.3: reverse a superseded stand-in once; post an agreed charge/concession only where the reprice does not already carry it. Cash, credit and asks use their own rules. Dismissal posts nothing. No sibling review can count the same give-back twice. |
| R22 | Xero outside spend/un-spend of member credit; #4219/#4270 | Free lot: Dr Credit, Cr External control for the explained spend; exact reverse for an undone spend, capped by what was written down. If an unreceived booking application must release, reverse that R10 application (Dr booking AR, Cr Credit), then write down the released lot. Net free member credit is unchanged for that release; the booking owes again. No Xero write, no newly granted note. Unexplained shortfall/in-flight operations defer or task, never auto-write-down. |
| R23 | Xero credit-note allocation, allocation removal, note/payment void, hand-made note adoption | Post/reverse the specific Xero-owned application or settlement fact through section 6, using its object/version and original links. An allocation changes which debt is settled; it never posts Bank/Stripe cash without a payment fact. App-origin echoes acknowledge coverage only. A void reverses the provider-owned fact once and creates one treasurer task where an app obligation/document still needs resolution. Never reverse an independently evidenced Stripe/officer cash fact just because its note was voided. Legacy note-derived bank hand-backs use section 10's explicit decision. |
| R24 | Late, superseded, duplicate or deleted-booking capture, retained or refunded | Record actual cash by R06 even if the booking is archived. Automatic return/approval creates RP by R05 and pays it by R12. Held money stays a liability/unapplied negative AR, not income. A keep decision applies it to an existing charge or creates the explicitly retained charge once; rendering uses that charge's invoice. Refunding an unexported/unbilled capture creates no credit against an unrelated booking invoice. |
| R25 | Ask raised/replaced/carried/withdrawn; intent setup/cancel; reminder; invoice delivery/retry; source-only name/date correction | No new money legs. Instruments name obligations and collectible slices; withdrawing an instrument leaves debt. A real price change is R02. Preserve #3340's collection scope: no automatic catch-up billing of historical under-collection, no card ask for a bank invoice already collecting it. |
| R26 | Historical import, back-post and correction | Link existing booking lines, credit lots, subscription snapshots, provider receipts and refund facts once. Reconstruct exact event pairs where evidence allows; otherwise an approved, explicitly labelled opening event uses Opening control. Unknown cents/attribution remain a blocking finding, never zero or an invented receipt. Corrections reverse/re-post with provenance; historical export coverage is adopted, not resent. The trial run (#4521) is described [after the steps in section 8](#the-trial-run-of-old-bookings-4521). |

A deposit settle (#5008, `INV-ADDPAY-053`) posts R01 for the whole charge and the
deposit's R08 applied to it, leaving the rest open; the balance request it raises
is an R25 ask and posts no legs until it is paid.

Paid future bookings carried over by #5005 post R01 and R08 through the manual
cash settlement, with an import row identifying their adopted history
(`INV-PAY-161`). They are never rendered to Xero by R26 back-posting or M13's
future document renderer: the club already received the money elsewhere.
No Opening-control posting is invented here; M9 owns historical adoption.

The application store enforces conservation in the same locked transaction:
net applications cannot exceed a source receipt, credit lot, refund obligation
or source capture's refundable cash, and every application refers to the
correct member/currency/instrument. Refund attempts reserve that capacity
before provider calls; duplicate provider responses collapse on source identity.
A balanced but wrongly attributed batch fails these checks. An unmatched
dashboard refund posts Dr unapplied member AR, Cr Stripe clearing until its
answer is known; an exact answer reclassifies that Dr to RP without moving cash
again. It cannot consume an arbitrary open refund obligation. #4361's dashboard
rule holds re-sends, adopts only the single exact matching debt automatically,
and otherwise asks once with Undo. Equal refunds at identical timestamps remain
distinct facts and answers; timestamp ordering never decides whose debt is paid.
Attribution and failure processing share the guarded refund/source claim: a
failed refund cannot later acquire a live application. If attribution preceded
failure, reverse that reclassification and its application with the cash batch
in one transaction; if no attribution existed, failure creates no RP obligation.

For example, a 20000-cent charge posts Dr AR 20000, Cr revenue/tax 20000. A
capture posts Dr Stripe clearing 20000, Cr AR 20000. An approved 8000-cent price
reduction posts Dr original revenue/tax 8000, Cr AR 8000, then Dr AR 8000, Cr RP
8000. Paying it posts Dr RP 8000, Cr Stripe clearing 8000. If Stripe fails that
refund later, reverse only the last entry: RP is owed again. A 300-cent Stripe
fee is separately Dr fees 300, Cr clearing 300; it changes no member balance.

## 5. One ownership table

Two-way sync works because each fact has one authority. Implement this table as
one typed, exhaustive registry consumed by inbound classification and outbound
planning (`INV-SSOT-001`); do not create competing direction-specific lists.
“Xero owns” means an accepted, evidenced Xero fact becomes an immutable app
posting. It does not grant Xero a general write to member money.

| Fact | Authority | Inbound action | Outbound action |
| --- | --- | --- | --- |
| Booking prices, fees, promotions, policy retention, subscription/joining charges and approved concessions | App pricing/policy/approval snapshots | Invoice-line/amount/tax edits create one treasurer conflict task; never reprice, waive debt or change entitlement | Render charge/correction slice once |
| Stripe captures, counted refunds, failures, processing fees and payouts | Stripe source identity and lifecycle | Xero payment/note echo acknowledges its manifest; a mismatch tasks, never changes card cash | Render exact receipt/refund/fee/failure slice |
| Officer-recorded cash or off-Xero bank receipt/hand-back | App audited receipt/close | Adopt an explicitly matched Xero counterpart as coverage, no new cash; amount/reference coincidence alone cannot match | Preserve existing manual-settle no-mint policy; explicit export/adoption only when that workflow permits |
| Bank receipts, manual bank payments/refunds recorded in Xero, their correction/void | Xero payment objects | R07/R14 or exact reversal, against identified obligations; unresolved member/source goes to task | Do not send the same fact back as a second payment |
| Member credit grant, application election, policy restore and approved adjustment | App, with source lots and approvals | Echo acknowledges the exact note/application; an unexplained provider difference tasks | Render/adopt the grant once, and allocate the same lot when spent |
| Credit-note outside spend/un-spend, provider allocation/removal and document lifecycle | Xero, within the named fact's scope | R22/R23; terminal void remains terminal; never invent cash or a new grant | Never undo a treasurer's outside spend; no automatic reissue of their void |
| Refund entitlement, which obligation an answer settles, keep/paid-another-way decision | App policy/officer, with #4361's narrow exact dashboard rule | Match exact source/application or ask once; no time/amount inference | Render money facts independently of inferred debt pairing |
| Contact/provider identity and document ids/status/coverage | Provider identity plus exact app manifest association | Record identity/lifecycle and guard stale results | Reuse or adopt exact object; do not create by display amount/reference alone |
| Membership eligibility, family coverage, paid-up interpretation | Existing membership rules; journal supplies settlement evidence | Payment posts can update a derived subscription state through its existing lifecycle; invoice editing cannot change membership type | Frozen subscription snapshot and covered-member list |
| Bank reconciliation, accounting-only invoices/expenses, returns and P&L | Xero | Import only scoped member settlement/outside-spend facts; other accounting stays outside this ledger | No general-accounting engine |

When an officer receipt later appears in Xero, a durable explicit source-link
association records that these are one receipt. If there is no such identity,
quarantine the apparent second receipt for Finance; do not deduplicate using
amount/date/reference, and do not apply both to the member automatically. The
same unique payment reference can identify the debt, but cannot prove that two
actual transfers are one payment.

## 6. One inbound door

A webhook, cursor sync, manual refresh, allocation refusal or repair tool must
all submit the same evidence to proposed `ingestXeroMemberMoneyChange`. None may
recount or update a running total. Transport receipt deduplication is separate
from economic fact idempotency.

1. Verify the webhook and durably record receipt through the existing inbound
   infrastructure. Fetch the current provider object outside all database locks;
   webhook payloads alone do not carry enough accounting evidence. Cursor sync
   and manual replay use the same normaliser and command.
2. Normalise the full object into cents, stable component identities, provider
   status and `UpdatedDateUTC`. The economic inbox unique key is **connection /
   tenant + object type + Xero object id + provider update timestamp**. Preserve
   timestamp precision; arrival time is never substituted. Missing timestamp,
   currency mismatch, ambiguous member/lot or same-version contradictory body
   means defer/refetch or task, no money. Reconnecting the same tenant preserves
   its source namespace; another tenant cannot adopt its facts.
3. Use section 5's registry to classify facts. Resolve existing export/source
   links first: a known app-origin echo records acknowledgement, not a posting.
   For nested payments/allocations without an independent update stamp, use the
   containing object's version, stable component ids and its accepted full set;
   never manufacture ids from array order. Invoice and credit-note deliveries
   observing the same allocation converge on one canonical component identity.
4. Enter the appropriate transaction/locks from section 3. Re-read the mutable
   business rows and object head, then win a guarded inbox claim. A second
   worker's lost claim runs no posting or side effect. Claims whose workers die
   are retryable under their attempt token; an applied event is never replayed
   as unprocessed because response bookkeeping failed.
5. Compare with the latest accepted object version **under these locks**.
   Older live snapshots are acknowledged as stale with no posting. Equal
   timestamp plus equal fingerprint is a replay; unequal fingerprint is a
   conflict. VOIDED/DELETED is terminal even if a stale live reading arrives
   later. A missing intermediate version is safe: compute the difference between
   the last accepted full fact set and this full set, not between arrivals.
   A partial/unreadable child list cannot be interpreted as removal.
6. Post the newly evidenced facts and exact reversals of removed/replaced
   provider-owned facts (R07, R14, R22, R23). Batch/source/application uniqueness
   also deduplicates one payment observed through several objects. For a changed
   amount reverse the old batch and post the new one. An invoice-line edit to
   an app charge records a conflict instead. Unexplained outside-spend deltas,
   inflight allocation/deallocation or unavailable evidence defer; #4219's
   allocation-refusal fallback still requires its confirming read.
7. Commit the journal, source/application links, object-head version, inbox
   outcome, audit, one conflict task if needed, derived lifecycle transition
   and any permitted outbox intent together. A guarded lost outcome cannot
   publish an active link to a voided object. A task is unique to the source
   fact/conflict, so repeated events do not ask the treasurer repeatedly.

For example, receiving an unpaid invoice with a voided edit note can reverse
that note's provider application, but R07 has no bank payment to post. It cannot
become paid by subtraction. Receiving an allocation removal reverses that
allocation's contribution; it cannot erase a separately evidenced card refund.
The views show cash returned and credit allocated as separate fields. A legacy
“refunded total” compatibility view may combine them during migration, but it
must sum their exact surviving components, including earlier edit notes; no
single latest-note overwrite is allowed.

Outside-spend convergence preserves #4219's automatic pay-link email through
the existing `INV-ADDPAY` flow, including COMPLETED-booking support and its stop
condition. It settles the existing invoice and creates no new charge. Free-lot
write-downs under #4270 retain their no-member-email rule. Delivery uses an
outbox after commit; no email or provider call is inside the posting transaction.

## 7. Outbound rendering and optional Xero

Sending to Xero describes posted facts; it cannot create an economic fact.
A pure planner takes an immutable ledger slice, its identity/descriptive
snapshots, the ownership registry, frozen account/tax settings and accepted
provider coverage. It returns a document/payment/allocation plan, or an explicit
conflict. It reads no mutable `Payment` total, current rate table or current
member name to decide historical money. Existing stored edit descriptions and
per-code promotion evidence stay render inputs; missing historical detail never
gets fabricated by repricing.

Each export manifest links exact posting components and applications to document
roles, source invoice and provider objects, with signed covered cents. It has
an immutable render revision, payload hash, frozen mapping and legacy key where
one already exists. A separate mutable delivery record owns attempts and enum
statuses. Active coverage uniqueness prevents a charge/fee component being billed
twice in the same role, while allowing a charge invoice and its distinct payment
record. A replacement after a genuine void is a new explicit render revision;
retrying a lost response always uses the original manifest and key. Never derive
a retry key from the current refund watermark or current set of voids.

M13 (#4525) ships the first role, `PRIMARY_BOOKING_INVOICE`, as an observer.
`createXeroInvoiceForBooking` still sends its own lines; the pure
`planPrimaryBookingInvoice` builds the same lines through the sender's one
composition, `buildPrimaryInvoiceLines`, and compares them in cents with the
booking's posted charge legs. Stay lines must
equal the stay component's live gross, the change-fee line the live fee
components', and the total what is covered; otherwise the manifest records
`CONFLICT` (`STAY_CENTS`, `FEE_CENTS` or `COMPONENT_UNUSABLE`) and covers
nothing. A covered plan also becomes `CONFLICT` when the
invoice Xero returns bills other stay or fee cents than were planned, as a
replayed create's original invoice can. The manifest is written after the invoice link, in its own short
transaction, under the invoice's existing correlation key
(`buildXeroBookingInvoiceCorrelationKey`): the first row
wins, and a failure is logged without changing the send or its operation. A
replay records it from the operation's stored lines. The frozen mapping keeps
the Xero tax type and the journal's tax codes side by side, untranslated. No
delivery record or dispatcher exists yet.

#5208 makes the journal's GST the figure of record on that one role (owner
decision, 18 Nov 2026, Option A), as a step inside M13. A COVERED plan for a
GST-registered club now carries each line's `taxAmount`, shared from the stay
component's live tax and the fee components' tax by `allocateTaxAcrossLines`
(largest remainder, earliest line first on a tie), and the sender sends that
plan's lines, so the invoice's tax equals the journal's to the cent. The frozen
mapping records it as `taxAllocation` (the cents per line, or `PAUSED`). A line
Xero returns holding other tax makes the manifest a `TAX_CENTS` conflict and
pauses the overrides for later invoices until finance clears it
(`docs/xero/ARCHITECTURE.md#the-journals-gst-on-each-line-5208`). Money already
posted and invoices already sent are untouched. #5473 extends it to the
supplementary invoice and the edit's credit note below: each carries the tax
its slices moved, behind the same safeguard. Their lines can net added and
removed nights, so each line takes its own GST at the rate the journal's tax
code records and only the residual moves, a cent at most a line
(`allocateTaxByLineSplit`); more is a `TAX_CENTS` conflict.

The next cohort (ALP-436) adds two roles to the same manifest, still as
observers: `XeroSyncOperation` keeps sending. `SUPPLEMENTARY_BOOKING_INVOICE`
(`planSupplementaryBookingInvoice`) bills a *slice* of the stay component,
because an edit corrects the whole component and charges the remainder: the
non-fee lines must equal what the edit's own `modification:` event moved the
stay charge by, and the coverage row names that event in `sliceKey`. A second
ask bills the movement of its review task's one live `review-close:` event, and
no fee. An edit whose lines itemise settled review shares bills each itemised
share too, and each share's movement was posted by its task's closure, not by
the edit's event: each closure is a slice of its own, keyed by its event, the
stay lines must equal the sum of the slices, and a closure moving a fee or a
give-back share netted against the charge is a conflict. Only the shares the
sent lines itemise count: one the single fallback line leaves out, or one
settled after the lines were built, is not covered by this invoice's manifest:
a second ask covers it when one is raised; when the ask was withheld because
this invoice was in flight, the closure stays uncovered and the officer's
uncollected-share record stands. The
change-fee line must equal the fee the event posted and the edit's
fee component's live gross, and is covered whole. A reduction netted against a
fee (`REDUCTION_NETTED`), a missing, reversed or ambiguous event, or any other
mismatch is a `CONFLICT` with no coverage. The primary invoice's coverage keeps
`sliceKey` empty (a CHECK says so), and the coverage key is role, component and
slice, so each edit's slice is billed once. `PRIMARY_BOOKING_INVOICE_UPDATE`
records what `updateXeroBookingInvoiceForBooking` sent: it covers nothing, and
is `COVERED` only beside a `COVERED` primary manifest for the same invoice and
total (`PRIMARY_UNMATCHED` otherwise; the deferred trigger enforces it). The
provider's gross total includes discounts and tax; it is never rebuilt from
unit prices. With no primary manifest or no usable provider total, no update
manifest is written. Two limits stand: coverage is
not yet summed across roles against the component's live gross (credit notes,
a later cohort, reduce it), and the supplementary sender has no replay, so a
manifest that failed to write stays unwritten.

The refund-note cohort (ALP-439) adds three more roles on the same manifest.
`REFUND_NOTE` covers the one live R05 refund debt (REFUND_PAYABLE) a note
answers, whole, never revenue; `REFUND_NOTE_PAYMENT` covers the whole R12
(Stripe clearing) or R14 (bank) cash slice its payment records. Both cover
whole components, so `sliceKey` stays empty. `createXeroCreditNote` and
`finishRefundCreditNoteSettlement` record them after completing their row, under
the note's and the payment's existing keys, with the Xero id as the provider
object; a replay hashes the stored request's lines, never rebuilt ones. A note
whose cents differ is `CENTS`; one naming no single debt (a watermark note) or a
missing R05 or R12 is `COMPONENT_UNUSABLE`; a debt an earlier note still
covers is `ALREADY_COVERED`. The coverage key refuses a race that loses; the
losing document retries once, sees the winner and records `ALREADY_COVERED`, so
it still has a manifest (#5553; all three roles here). One limit: a Stripe
dashboard refund's note keeps its cover when the answer that named its debt is
undone (#5535), so the note of the refund that then pays the debt records
`ALREADY_COVERED`. The first note is still standing in Xero, so neither release
reason (`VOIDED`, `NOT_FOUND`) is true of it, and a new reason is a schema change
for the milestone that sends from these manifests. Nothing sent changes: both
notes go to Xero as before, for two real refunds. A bank note's R14 is read
from what is posted: `paidAnotherWay(record)` for a close, else
`handBackPaid(task)` for a hand-back (including a cancellation noted on its own
record, a card-shortfall part and a review closed by hand), each at its live
chain tip, so a reversed R14 is never covered. A hand-back paid "In cash" posts
its R14 on CASH while its Xero payment settles to the bank code: a known
`COMPONENT_UNUSABLE` conflict. Since M6b (#4518) a bank note from one joiner's
refund out of a group organiser's card payment, closed paid another way (#5267),
is covered by its close's R14, on the joiner's booking. So is the R13 of a
reopened joiner refund closed by bank: the row is sent again on its own Stripe
key, so the failed refund is the one that answered that key's reservation. When
two refunds answered it, or none (a refund from before M6b), it stays a
`COMPONENT_UNUSABLE` conflict. An old whole-group refund (a plan frozen before
#3653) closed paid another way posts no R14, so each of its joiners' notes stays
that conflict until M9 (#4521). A payment left
unsettled, part-settled or found already settled records nothing.

`FAILED_LATER_REFUND_REVERSAL` records the invoice #4369's
`createXeroCardRefundReversalInvoice` already sends at a paid-another-way close
(`INV-PAY-151`), after completing its row, under its key
(`cardRefundReversalInvoiceKey`) with the Xero invoice as the provider object;
a replay hashes the stored request's lines, which a retry keeps. The close's record names the card
refund row it closed (a still-owed rest, the row it was first owed on), that row
the one refund Stripe failed later, and that refund's R12 its R13: the
`reversal:<journalId>` batch's Stripe-clearing debit, covered whole. An invoice
for less than that R13, because the close paid back part or the card note's
excess was smaller, is `CENTS` and covers nothing; never a part cover. A row
owed for no failed refund or several, an R12 missing or not yet reversed, or an
R13 itself reversed, is `COMPONENT_UNUSABLE`; an R13 an earlier reversal covers
is `ALREADY_COVERED`. Both replays (this and the primary booking invoice) read
the stored lines and their basis through one reader, `storedInvoiceRequestLines`.
As on every other manifest since #4632, the frozen mapping records the
line-amount basis and line tax types the invoice was sent with: the rendering
the sender resolved for the booking and built it under, or a replay's stored
request's own, never the schedule's current treatment.

The capture-receipt cohort (ALP-605) adds `CAPTURE_RECEIPT`, which records the
cents each existing capture sender stores, and those senders still send exactly
what they sent before: the primary invoice's Stripe payment, a change capture's
receipt legs, a supplementary invoice's payment, a kept late capture's payment
and a PARTIAL invoice repair. Once a sender has stored a Xero payment id it calls
`recordCaptureReceiptManifest` with the payment's own idempotency key, which is
both the manifest's legacy key and its coverage row's `sliceKey`. The pure
`planCaptureReceipt` covers those cents against the capture's live R06
`STRIPE_CLEARING` debit (`memberMoneyEventKeys.capture`) less what other
receipts already cover, so several receipts may name one capture while the
primary invoice still bills each component once. More cents than are left is
`CAPTURE_CENTS`; a payment naming no one capture, or a capture with no live
receipt, is `CAPTURE_NOT_JOURNALLED`; either covers nothing. The primary
invoice's payment names the one capture the split saved with its link says its
cash came from (`intentsRecordedByPrimaryCash`). This cohort does not split one
payment across captures: a primary payment whose cash came from several, and a
primary-invoice gap invoice's payment (its queued payload names several
captures and no `paymentIntentId`), name no one capture and record that
conflict from the sender, and nothing from a PARTIAL repair. Only cents a stored
payment sent are coverage, never the unsent rest of a capture. Bank, cash,
credit-release and refund-note payments are not this role. The recorder holds
the capture's `PaymentTransaction` row in its own short transaction, and a
failure is logged without changing the send; the row is then written only where
a replay re-reaches the stored payment id, which the supplementary sender and a
closed repair never do. A PARTIAL repair records a recovered
payment only when its outbound operation or the original invoice response proves
which payment was sent; an inbound bank payment may close the repair but adds no
capture coverage. Primary invoice replays preserve the stored payment through
completion so a later replay can retry a failed manifest write, and record it
as soon as they read it, before anything else in the replay can fail. A primary
run that fails after Xero took its payment and after its link was stored
records the receipt in its failure path, before failing the row. It also writes
the payment beside the error on the FAILED row, but that copy survives only an
officer's inline retry: the outbox fails the same row again with the error
alone, so a queued run relies on the failure-path record.
A supplementary invoice names the capture its queued payload names; an
officer's inline retry of a FAILED one passes that payload's
`paymentIntentId` to the sender, so the retry's receipt names the same capture
the outbox run would have.

The combined group invoice cohort (ALP-437) adds `COMBINED_GROUP_INVOICE` on
the same manifest, and `createXeroInvoiceForGroupSettlement` still sends,
emails and voids exactly as before. `planCombinedGroupInvoice` runs each
committed child through the primary invoice's own match
(`coverBookingInvoiceLines`); any child's conflict, or a component a primary
invoice or another combined invoice still covers (`ALREADY_COVERED`), covers
nothing. The manifest names the organiser's booking and the settlement, under
the attempt's key (`groupSettlementInvoiceCreateKey`); a replacement invoice is
the next attempt, never a second render revision. Only a kept invoice is
recorded, after its bind; an already-bound return replays it from the CREATE
row's stored lines, matched across the children together because those lines do
not say which child each bills. The replay reads its children from the stored
request's `childBookingIds`. A request written before that key existed falls
back to the children committed now, matched on totals only, so there a child
swapped for another with the same charges would be covered in its place: a
stated limit of those older rows. A built plan is also held to the lines Xero
says the invoice bills, line by line in the order sent (#5479): the count, each
line's trimmed description, quantity and unit amount in cents, after the
primary invoice's own cents and tax check
(`confirmBilledCombinedGroupInvoice`). The order is the sender's own
(`combinedGroupInvoiceLines`, one function for both). The first difference is a
`LINES_DIFFER` conflict covering nothing: every cents total agrees, so it is no
stay or fee cents conflict, but the manifest cannot say which child each line
bills. Live invoice cover is read last, after the journal and the billed lines
(`alreadyCoveredPlan`, in the recorder): `ALREADY_COVERED` is the one conflict
a release turns into cover, so it is recorded only for an invoice no other
check refuses, and a `LINES_DIFFER` invoice behind an earlier invoice's cover
stays `LINES_DIFFER` after that cover is released. This relies on Xero echoing
the descriptions it was sent; any difference
beyond the ends' whitespace is a visible conflict, the safe direction. Finance
learns of one as of any manifest conflict today: the recorder's warning log
line and the manifest row itself (`outcome = 'CONFLICT'`), since no officer
screen lists manifest conflicts yet. What they do: open the invoice in Xero and
compare its lines with the group's bookings; if each child is billed what its
booking holds, nothing needs changing in Xero, and the conflict records only
that the manifest could not vouch for the invoice. The replay is not held to
Xero's lines: a rerun of the same attempt overwrites the stored request
(`createXeroInvoiceForGroupSettlement`) while Xero, deduplicating by the
attempt's key, returns the first run's invoice, so a replay after a failed
first recording plans the rerun's children against that invoice. A stated
limit: the replay has only the stored request to read, and the lines Xero
returned are not stored.

A primary invoice and a combined invoice never both live-cover one component
(a partial unique index). A group child can still get a primary invoice of its
own while the organiser's combined invoice covers its charge: the organiser
pays by card after the Internet Banking combined invoice was raised, the
settlement abandons that invoice and queues one primary invoice per child.
That primary's recorder reads live invoice cover (`readLiveInvoiceCoverage`)
in its own transaction and plans `ALREADY_COVERED` against it
(`alreadyCoveredPlan`, the rule the combined invoice's recorder applies too), so it
records a visible conflict row with no coverage instead of meeting the index
(#5478). Its problem text names the invoice that held the cover when the row
was written; that invoice may be void since. A COVERED plan that loses the
race for its coverage key retries once (`retryLostCoverageRace`) and then sees
the winner.

Cover on release extends to the primary: its conflict's successor, under the
primary key plus `|after-release`, covers the components at the next
generation once the combined cover is released
(`coverPrimaryConflictAfterRelease`). Three writers try it, each after its own
commit: the recorder after its row; every release of a combined invoice's
cover, for each child its released manifests froze, after retrying the
settlement's bound replacement invoice (the release commits, then the
replacement, then the children); and the payments
cycle's sweep below. The successor is planned from the stored request of the
child's primary CREATE operation that linked the conflict's invoice. That
operation records the invoice it linked in its request in the same transaction
as the payment's link, before the recorder runs, so it is found while still
RUNNING, after it FAILED, and after an operator resolved it by hand; only an
operation from before that record existed is found by the `xeroObjectId` its
completion sets. Whichever of the recorder and a release commits second
therefore sees the other.

The replacement and a child's own primary never claim one child: a child gets
a primary invoice only from a card settlement, which is refused while a
combined invoice is bound, first retires any invoice the settlement still
points at, and leaves the child paid; a combined invoice bills only children
not yet settled.

The sweep (`sweepCoverablePrimaryConflicts`) re-plans every primary
`ALREADY_COVERED` conflict that is not released and has no successor: the same
rule as `isCoverableConflict`, held to the same rows by the real-PostgreSQL
test. A run reads at most 1,000 (ten pages of 100), starting at a random
manifest id and wrapping round, so conflicts that stay blocked never starve the
rest; a conflict whose re-plan throws is counted and makes the cycle's run a
warning. While the combined invoice carries money and keeps its cover, the
conflict stays.

What the ledger holds when the child's invoice or charges change before the
release (#5478 review): the successor covers the invoice as created, planned
against the child's journal as it is when the cover is released. If the stay
charge changed meanwhile (an edit took it from 4,500c to 7,500c while the
invoice still bills 4,500c), the invoice's lines no longer equal the stay
charge's live gross, so the re-plan is a `STAY_CENTS` conflict and no successor
is written. A stated limit: the invoice does bill 4,500c of that stay, and the
edit's extra 3,000c is covered as a slice by its own supplementary invoice, yet
no manifest ever covers the first 4,500c. The conflict stays visible for good,
and stays in the sweep's work set, where every payments run (every 15 minutes)
re-plans it to the same answer. The successor is not planned from the journal
as it stood when the conflict was raised: the conflict row freezes no
component, and the re-plan against the journal as it is now is also what keeps
a successor from covering a stay cancelled since. An update of the
child's invoice stands on the successor once it exists; an update recorded
before then stood on a conflict, so its row is `PRIMARY_UNMATCHED` and stays
so (manifests are write-once). It loses nothing: an update copies the issued
invoice's amounts and covers no component. Primaries refused before this release have no row, and
none is backfilled. A read-only query lists the candidates: every group
child's created primary invoice with no manifest row. That is wider than the
refused ones (it includes a child invoice created before primary manifests were
recorded) and misses an invoice whose CREATE operation linked it but never
reached `SUCCEEDED`, so read each row against Xero before relying on it:

```sql
SELECT o."id", o."localId" AS "paymentId", p."bookingId", o."xeroObjectId"
FROM "XeroSyncOperation" o
JOIN "Payment" p ON p."id" = o."localId"
JOIN "Booking" b ON b."id" = p."bookingId"
WHERE o."entityType" = 'INVOICE' AND o."operationType" = 'CREATE'
  AND o."localModel" = 'Payment' AND o."status" = 'SUCCEEDED'
  AND o."xeroObjectId" IS NOT NULL AND b."parentBookingId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "MemberMoneyExportManifest" m
    WHERE m."documentRole" = 'PRIMARY_BOOKING_INVOICE' AND m."bookingId" = b."id");
```

Coverage ends only by an insert-only `MemberMoneyExportCoverageRelease` row,
written by `releaseCombinedGroupInvoiceManifest` (from the void handlers, the
recorder or the payments cycle's sweep below) when Xero holds the invoice void
or holds no such invoice, never when it carries money; the next document then
covers the component at the next coverage generation. Every check for cover
already held, the invoices', the edit credit note's and the three refund
roles', counts only live cover, by one condition (`LIVE_COVER_MANIFEST`,
#5724). Nothing releases refund or edit-note cover yet. Whoever builds that
release must also settle two things these checks do not: a note recorded
`ALREADY_COVERED` before the release stays a conflict, as only the two invoice
roles have a successor under `|after-release`; and a capture receipt's sum of
the cents other receipts cover (`coveredByOtherReceipts`) still counts
released rows. A replacement invoice
whose settlement's earlier invoice still covers a child is `ALREADY_COVERED`
like any other: a visible conflict row with no coverage, so nothing sent to
Xero goes unrecorded, even behind an earlier invoice that carries money and
keeps its cover (owner decision, 25 Nov 2026, #4525). When the earlier
invoice's cover is released, the conflict becomes cover. The manifest is
write-once, so the conflict row stays as history and one successor manifest,
under the attempt key plus `|after-release` (`coveredAfterReleaseKey`), covers
the components at the next generation. The recorder writes it after its own
row, re-planning the components against live cover; the release's retry of the
bound invoice's record reaches the same step, so a release and a record in
either order end covered. The retry finds the replacement's CREATE row by the
invoice it names, or, while its email is still sending and the row names no
invoice yet, by the current attempt's key (`groupSettlementInvoiceCreateKey`).
Its reads take no lock, so it reads the settlement's binding again after the
rows and trusts an unnamed row only while the settlement still names that
invoice: an abandoned invoice is never bound again, so no later attempt's
request is ever recorded under the abandoned invoice.
While the earlier invoice carries money and keeps its cover, the plan is still
`ALREADY_COVERED` and the conflict stays, visible, with no cover. Only an
`ALREADY_COVERED` conflict gains a successor, never one for another reason, and
never one whose own invoice is already void. A manifest recorded after its own
invoice's void found nothing to release is released by the recorder: it reads
the invoice's finished VOID operation and releases for the reason that row
records (void or not in Xero; never when it carries money). The void handler
releases before completing that row and once more after, so a record and a void
in either order end released.

Three gaps leave cover live on a void invoice, and one sweep heals them. Two
are crash windows, each a process crash inside an already narrow race. On the
handler side, the void handler completes its VOID row and dies before its last
release, while a record committed beside it read that row unfinished. On the
recorder side, the recorder dies after its own row or its successor commits and
before it reads the VOID row or re-reads the invoice's releases, after the
void's last sweep has run. The third is the deploy: while the old colour
drains, its void handlers finish VOIDs and write no release at all. The
payments cycle's `combined-invoice-cover-release` task
(`sweepVoidedCombinedGroupInvoiceCover`) releases every unreleased combined
manifest whose invoice has a SUCCEEDED VOID that ended it, for that VOID's
reason, through `releaseCombinedGroupInvoiceManifest`, the one release writer;
its retry of the bound invoice's record then turns the replacement's
`ALREADY_COVERED` conflict into cover. A VOID that found the invoice carrying
money ends nothing and is never released, and one not yet SUCCEEDED is never
read. The bound is one payments cycle: the next run, at most about 15 minutes
after the VOID completes or the crash, once the new code runs the cron leader.
A run starts from those VOIDs, oldest first, and reads only invoices still
owed a release, so live and money-carrying invoices never fill its pages; it
reads 5,000 such VOIDs at most and warns on admin cron health when it stops
at that cap or a release fails. The sweep is a lane decision under the owner's standing instruction of 25
Nov 2026, the recommended option, for the owner to confirm.

The edit credit note cohort (ALP-753, #5253) adds `MODIFICATION_CREDIT_NOTE`,
and `createXeroCreditNoteForModification` still sends and allocates exactly as
before. Once its row has completed, or gone PARTIAL (the note is in Xero
either way), it calls `recordModificationCreditNoteManifest` with the lines it
sent and its key (`creditNoteIdempotencyKey`). `planModificationCreditNote`
mirrors the supplementary invoice through the same stay-slice match
(`matchStaySlices`): the note returns a slice of the stay component, the
negated movement of the edit's own `modification:` event, covered as positive
cents and keyed by that event; a review task's note returns its task's one live
closure; each settled review share the lines itemise is a slice of its own. A
note that nets a change fee (a fee line, or a fee its event moved) is
`REDUCTION_NETTED`; an increase, a share moving the other way, or lines that do
not carry exactly the slices is `STAY_CENTS` or `REDUCTION_NETTED`; a missing,
reversed or ambiguous event, and a give-back or billed-offset note (which
returns applied credit or a billed offset, not a stay slice), are
`COMPONENT_UNUSABLE`. A slice another note of the role still covers is
`ALREADY_COVERED`, with no coverage. The coverage key refuses a race that
loses; the losing note retries once, sees the winner and records
`ALREADY_COVERED`, so it still has a manifest. A booking-anchored clearing note has no edit behind it and records
nothing. The role's coverage is a group of its own: an invoice's cover of an
event's slice and a note's cover of another event's never meet, and summing
coverage across roles against the component's live gross is still the later
step named above. One limit stands, shared with the supplementary
invoice. The sender has no replay, so a manifest that failed to write stays
unwritten until the same operation runs again. Since #5473 the manifest is held
to the lines sent and the lines Xero returned (`confirmBilledSliceDocument`):
when Xero answers a repeated key with a document an earlier attempt is known
to have raised under other line tax (its operation names the document, or
Xero holds exactly the tax it sent, and its lines bill the same total), it is
planned from that attempt's stored lines and frozen
`taxAllocation: "EARLIER_ATTEMPT"`; when the earlier attempt sent no line tax
and its outcome is unknown, the manifest is a `TAX_CENTS` conflict
([Replays](../xero/ARCHITECTURE.md#the-journals-gst-on-each-line-5208)). The
frozen `taxAllocation.method` says how a document's line tax was shared: a
primary booking invoice carries `JOURNAL_LARGEST_REMAINDER` (the journal's
figure shared in proportion to the lines), a supplementary invoice and an
edit credit note carry `JOURNAL_LINE_SPLIT` (each line's own GST at the rate,
with only the residual cents moved). The shared match also
refuses a reversed share closure for both documents, which the reader already
drops (`readReviewClosure`).

The booking-invoice family's round trip runs on the provider fakes
(`xero-booking-invoice-manifest-round-trip.realdb.test.ts`): the primary
invoice, an edit's credit note and a supplementary invoice billing a change fee
and a settled review share are sent through the app's own senders over
`xeroTransport`, read back through the app's own client, and each recorded
manifest must cover exactly the lines Xero holds, its stay lines by
`BOOKING_REVENUE` slices and its fee line by `FEE_REVENUE`. A repeat send moves
no manifest, and a second note on the same slice is an `ALREADY_COVERED` row
with no second cover. The read-back and the check live in one helper
(`src/test/providers/manifest-round-trip.ts`), written for the refund-note
(#5278) and failed-later reversal (#5287) round trips to reuse.

| Rendered object | Ledger slice and coverage rule |
| --- | --- |
| Primary, supplementary or combined group invoice | Exact issued charge components, including fee coverage assigned once. Combined invoices consume child charge coverage; individual child invoices cannot consume it again. Pending bank-transfer obligations already have R01 postings. |
| Reduction, cancellation or clearing credit note | Exact negative charge components; clearing an unpaid invoice carries no payment. A clearing note is a rendering of R04, not a refund event. |
| Account-credit note and allocation | Original R09/R11 grant/restore lot and R10 applications, subject to the existing restore/noteless policy. This patch queues the note on today's credit row when a manual grant is approved. The ledger render replaces that queue, adopts `xeroCreditNoteId` and the `ADMIN_GRANT_CREDIT_NOTE` link, and does not raise another note. An already-exported grant cannot become a second expense at spend. |
| Refund note and its payment | Charge reversal/entitlement plus R12/R14 cash slice, linked separately so a composite note cannot double-count the price reduction. Never one invoice-applied edit credit plus another full credit for that same reduction. A note can remain outstanding before hand-back; only the cash slice creates its payment. |
| Capture receipt, including late/change capture | R06 applications across the invoices actually billing those obligations. A capture of 8000 with only 5000 room on one invoice is fully recorded through valid remaining targets; unexplained room is a task/unapplied receipt, never silently clipped. No invented second revenue charge to fit the cash. |
| Failed-later refund reversal | R13, rendered by #4369's sender: a reversal invoice for the cents a card note covers at a paid-another-way close, coded like its credit note, paid into Stripe, never emailed/allocated. Dated the close day or first open day after Xero's lock; the reference keeps the close day. A voided one is never raised again. Covers its R13 whole, or records a conflict. |
| Stripe fee/payout | R16/R17 provider balance facts; no second fee where Xero's connected feed already covers the exact transaction. Missing external identity is a conflict to resolve, not amount-based adoption. The interim poster (#4997, `INV-INT-053`) already sends each fee, payout and return, so this family adopts its documents by their `XeroObjectLink` (localModel `StripeXeroPosting`) and the Stripe id in the reference, never by date: a re-dated fee is not a conflict, and parity compares the document date frozen in the link. A payout resolved in Xero has no link and counts as entered by hand, never re-sent. |

A component may be covered partly by more than one provider document, but the
sum of live coverage cannot exceed it. Refund notes are capped by the recorded
cash/charge slice they actually answer, per capture and target, not a booking's
unrelated invoice. Thus a partially exported 8000-cent capture with only 5000
recorded gets at most 5000 of refund documentation against that recorded slice;
its remaining receipt/refund pair must be rendered or adopted together. A
5000-cent late capture and refund can be exported as that matched pair, net
zero, without disturbing the cancelled booking invoice. If neither reached Xero,
no credit is raised against that unrelated invoice. Preserve existing legacy
no-receipt/record-by-hand handling until exact coverage has been established;
new paired rendering requires the approved child and round-trip proof.

The dispatcher commits a guarded attempt claim, calls Xero outside the
transaction, then records object identity/coverage under section 3's order.
An ambiguous create response is reconciled by that same manifest's identity,
not blindly retried with another key after provider key expiry. A rejected or
lost claim may retain the returned object as evidence, but cannot mark its
coverage live against a newer void. A crash after create, payment or link commit
resumes the remaining manifest steps, not a fresh document. Existing amount-based
and joining-fee keys are retained for adopted/in-flight legacy operations; new
manifest keys begin only after their old producers drain.

With Xero off, all local posting, receipts, balances and refund obligations
still work. The app does not call a provider or depend on an invoice id to
record bank money. Unique opaque payment references identify obligations;
finance:edit receipt recording is audited and idempotent, permits partial
receipts, and never asks an officer to edit a running total. Existing manual
mark-paid refuses invoiced bookings as before; the new receipt workflow is a
separate proposed child with its own permission/UI contract.

Connecting Xero later starts with exact adoption and a Finance-reviewed baseline
of journal slices already represented there. Export only uncovered slices;
opening history cannot be both an opening balance and replayed revenue. A
currency or control-account bridge discrepancy holds activation/export until
resolved. Disconnection stops delivery, not journalling. Reconnection resumes
manifests under the same source namespace.

## 8. Cut-over, proof and retirement

Change authority only after the evidence is complete. This is a programme of
independently useful releases, not an atomic epic and not a timed shadow period.
No schema change is made here. Implementation follows the
[blue/green sequence](../BLUE_GREEN_MIGRATION_POLICY.md#required-sequence), with
old-code rehearsals, rollback evidence and owner-only production operations.

| Step | Shippable outcome and gate | Modules and invariants that change or retire |
| --- | --- | --- |
| A. Expand and protect | Add inert journal, accounts, source bridge, constraints, restricted grants, ownership registry and read-only verifier. Resolve section 10's retention decision; close #4482 before claiming durable append-only storage (M1 #4513 and M2 #4514 delivered both). No reader/provider change. | Keep all existing repair and census modules. Extend `INV-MONEY-032`/`033` to journal immutability and whole-batch keys; preserve the booking confirmation fence. No invariant retires. |
| B. Post every event and reconstruct history | Cohort-by-cohort adapters post alongside existing source writes in their transactions, including pre-settlement payable bank charges and subscriptions. Backfill deterministically through the same planners. Require full population coverage, conservation, source uniqueness and exact historical provider coverage. The existing seven-identity census must be `GATE_OPEN`; the journal adds its own per-account/obligation/lot proof. | `booking-ledger-*-sync.ts`, `member-credit.ts`, `payment-transactions.ts`, subscription/fee writers remain compatibility participants. Preserve `INV-MONEY-008`/`009` snapshots; restate `INV-MONEY-034`–`036` as source-to-journal contracts. `rate-derived-night-price-backfill`, `stored-night-price-repair*` and orphaned-credit backfills stay available for evidenced history resolution, not auto-run. No general deletion of repairs. |
| C. Switch inbound authority | After #4460 proofs and old-worker drain, all Xero sources use section 6, and compatibility projections are written only by the journal adapter. Deploy restricted writer capability/import rules with an explicit shrinking legacy allowlist. No mixed old recount/new posting workers. | Retire money-mutation arms of `xero-inbound/credit-note-repairs.ts`, `recount-left-unsettled.ts`, `kept-settle-correction-recount.ts` and the old inbound paths into `reconcilePaymentAggregates`; retain transport, identity lookup and audit responsibilities. Fold `xero-credit-note-spent-outside-app.ts` and `xero-credit-note-mirror*.ts` economic planning into R22, preserving refusal/sweep triggers. Replace `INV-ADDPAY-021`'s Xero-to-card-total raise/floor logic with fact ownership. Preserve `INV-MONEY-007` approvals/outside-spend exceptions. |
| D. Move readers, one reversible surface per PR | #3584 foundation and officer panel → member panel → history → confirmation → finance → modification email, plus its separately scoped data export. Columns still written and compared. Corpus pins and whole-history surface parity gate each move; classified differences need existing approval or the owner. | Readers use one projection/store, extending #3584 rather than maintaining another balance helper. `INV-PAY-020` reads journal settlement evidence; `INV-MONEY-030`/`031` preserve provenance and officer-only verdicts. No writer policy or repair retires merely because a screen moved. |
| E. Switch outbound and provider coverage | Fold #3585 into section 7's rendering child: cover booking, group, subscription, fee, credit, refund and Stripe documents, including in-flight/adopted operations. Enable only proved document cohorts. Xero-off bank receipt workflow may ship after B/D independently. | Retire fee-gap reconstruction in `xero-primary-invoice-fee-gap.ts`/`xero-primary-invoice-fee-at-link.ts` once explicit fee coverage replaces it. Replace refund watermark/gap inference with manifest coverage; retain old-key reconciliation for unresolved operations. `INV-PAY-050`, `070`, `101`, `119`, `144` become exact coverage/method contracts; provider idempotency remains. #4361 stage-2 markers and no-historical-document stop conditions remain until their own approved transition. |
| F. Move remaining decision inputs and drain legacy operations | Separately move #3586 blueprint groups B–E: non-line Xero amounts, lists/queues/SQL filters/previews, refund sizing, ask/recovery sizing, cancellation/settle inputs, diagnostics and operator scripts. Prove no active reader depends on a mirror; exact #4361 answers replace inference only after legacy cases are resolved. | `payment-reconciliation.ts` remains the settlement lifecycle, not a repair to delete. `reconcilePaymentAggregates` loses economic decision authority; any instrument/status projection stays explicitly named. Replace only recount/reconstruction arms of `xero-booking-repair-*`, `xero-refund-note-link-repair.ts`, `xero-applied-credit-allocation-repair.ts` and `cron-credit-reconciliation.ts` with coverage/task checks. Retain provider failure recovery, missing-document delivery and fraud/double-instrument controls. Restate `INV-PAY-046`/`047` race guards on obligation/instrument revisions. |
| G. Stop writing obsolete totals | After F deploys and drains, an expand relaxes required legacy columns; code ignores them and removes writes. Census stops comparing abandoned totals, keeps coverage/integrity and adds trial balance/application conservation. Rehearse both colours. | Retire the Payment-mirror half of `INV-PAY-103`, construction/mirror arithmetic of `INV-PAY-047`, mirror-only `INV-PAY-037` clauses, `refunded-total-shortfall-audit.ts` and `payments:audit-refunded-total`, `bookingLedgerCensusSql` and mirror-residual audit scripts. `INV-MONEY-037` becomes a structural coverage monitor. Retire column-only `REFUND_MIRROR_*` classes after every instance is resolved/acknowledged; preserve retired acknowledgement compatibility. |
| H. Contract on the owner's timing | In a later release after all older colours drain, #3586 drops its six columns. Rollback restores schema only; returning to pre-G readers requires a proved reconstruction and parity, not merely re-adding columns. Subsequent compatibility removal has a separate gate. | Drop `Payment.amountCents`, `creditAppliedCents`, `refundedAmountCents`, `additionalAmountCents`, `changeFeeCents`, `Booking.finalPriceCents`. Retire only mirror clauses of `INV-PAY-018`, `046`, `047`, `INV-MOD-002`/`038`, `INV-ADDPAY-015`; retain captured-truth, traceability and refund-cap equivalents. Legacy backfill/repair entry points retire only after their population is empty, evidence retained and rollback window closed. |

The [#3586 blueprint](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3586#issuecomment-6005385405)
corrects the old “two migrations and done” assumption: readers and writers'
decision inputs move first, then stop-writing with a compatible expand, then
contract in another release. It also inventories raw SQL, backup sentinels and
diagnostics grants that must move. Nothing here authorises deleting transaction
refund fields or booking build-up evidence simply because their names resemble
the six columns. `MemberCredit` becomes a journal-backed compatibility view
before any further removal; it cannot remain a second independently writable
balance after the switch (`INV-PAY-019`).

`ib-hold-clearing*-audit.ts`, cancelled-payment flattening and orphaned
applied-credit backfills stop repairing monetary copies only after their historic
population is discharged and replacement charge/application coverage checks
exist. Sold-night provenance/reconciliation, tax checks, capacity, provider
recovery and security checks survive. No “about 70 modules” deletion by filename:
the implementing child records each exported function as retired, retained or
replaced, and removes its callers/tests/docs together. A mixed-responsibility
module can shrink without being deleted. Permanent invariant ids become
retirement stubs pointing here, never disappear or get reused.

### Evidence required before a switch

Proof must cover the whole population and both directions, not just balanced
sums. Extend #3583's read-only RepeatableRead census and #3584's corpus rather
than creating a competing definition. Require zero unexplained differences,
zero missing sources, unique applications, exact tax/coding sums, per-member
credit conservation, group/family conservation and agreement between legacy
booking lines and journal projections. An acknowledgement is specific to its
booking/field/cents; it cannot waive an unbalanced journal or fabricate missing
cash. The owner resolves the already-open private history decisions and runs
production proof privately; agents use only synthetic fixtures here.

[#4460](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4460)'s stateful
Xero/Stripe fakes, served to the app's real provider clients by
[#4908](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4908)'s test
transports, are prerequisites for activating each provider pair. Test
render → ingest → no new economic posting, and inbound fact → render → echo →
no duplicate, for **every** row of sections 4/7 and section 9. Contract fixtures
must exercise actual provider object shape/status restrictions; no live provider
is used. Generated sequences include duplicate delivery, reversed order, equal
stamps/amounts, partial payments, failed-later refunds, outside spend/undo,
allocations removed, locked periods, disconnect/reconnect and crashes before or
after every external/local commit. Compare economic projections and exact
source/coverage identities, not local ids generated on each run.

PostgreSQL tests must refuse unbalanced/incomplete/extended batches, duplicate
source/reversal attempts, forbidden direct/import/SQL writes and all parent
cascade paths. Race proofs include inbound void against outbound completion,
receipt against cancel, two credit spenders, two refund answers and old/new
worker drain. Mutation probes remove a balancing leg, source key, claim, version
check, terminal-void rule or import restriction and must fail meaningfully.
These are requirements for implementation children, not tests run by this
documentation task.

During B–F rollback can revert readers while journal-backed compatibility remains
complete; inbound authority must not be rolled back to stale legacy recounts.
Rebuild their projections under a controlled drain before that boundary is
crossed. Before G save durable per-row legacy values and ship a dry-run-first
reconstruction tool, prove it with post-switch events and parity. After H a
schema rollback alone does not restore money. Never restore a production backup
as an automatic downgrade and lose intervening events.

### The trial run of old bookings (#4521)

M9 parts 2 and 3 delivered step B's dry run for bookings (2a), paid groups (2b) and account credit (3):
`pnpm run member-money:back-post`, in
[`MAINTENANCE.md`](../MAINTENANCE.md#try-the-member-money-back-post-on-a-restored-copy-4521).
It always rolls back. Part 4a adds old subscription bills and joining fees
(below). Bills held only in Xero and the run that saves are other parts.

Each booking is one transaction, in this order:

1. The old ledger's missing lines, then R01, an R26 for each edit and review,
   and R04, each event with its own lines on its own day.
2. R06 and R07, one payment row at a time, oldest first, each posted `deferred`.
3. R05 where a stored row names the debt and accounts for every cent of it; then
   R12 by the slice key that row marks, and R14. A refund no row names is
   posted unapplied, and said. Then R08: each receipt, oldest first, collects
   what the charge still owes. Collected before the refunds, $300.00 in, $60.00
   back and $50.00 more in on a $290.00 charge would leave the $50.00
   uncollected. A booking with account credit on it is tried with its member's
   credit, below, and its receipts collect after that credit.
4. A voided bank refund note nobody has answered leaves the booking out (D2).
5. The journal's deferred checks, run with `SET CONSTRAINTS ALL IMMEDIATE`.
   They wait for a commit, so a rolled-back run would never meet them.
6. The judgement: the booking-ledger census with its journal comparisons, the
   receipt and refund censuses, the application caps, the old ledger's card and
   bank money against the journal's, and what the app's records say is owed or
   kept against what the journal holds. Anything that differs leaves the whole
   booking out. Two findings are the live journal's own expected state, and pass
   on a booking it already held: cash collected on a charge cut since, as far as
   the cut goes, and a reservation whose card refund row is still open. Funding
   a refund takes its receipt's collection back and collects the rest again.
   That is no new collection, and the excess it leaves is that much smaller.

A booking with no charge to post is "not a sale" only where nothing says it was
one. A paid event, money received before any cancellation, or account credit a
cancellation did not give back leaves it out instead. A paid event a later
reversal took back says nothing, and neither does a $0.00 one on a $0.00 booking
with no money and no credit on it. The reason is `DATE_UNKNOWN` where its
cancellation has no day, else `SALE_WITHOUT_CHARGE`. The old ledger confirms a
cancelled booking only from its cancellation's stored figures, so one cancelled
before events were kept, or refunded in full first, has none.

Two limits. An edit whose price is already inside the confirmation's nights has
only its fee left to post, so a booking back-posted before its edit shows the
later price from the first day. The app did not keep whether an old hand-back
was cash, so it posts from the bank and the list says so.

#### A paid group

One settlement and every joiner its organiser ever paid for are one
transaction, because one receipt (R15) pays for all of them. Each joiner takes
the steps above. What is the group's own:

- **Which payment paid for a joiner** is one rule (`INV-PAY-195`). Only a card
  payment can be followed by another, so an earlier payment's joiners all have a
  refund debt naming it.
- **The receipt** of the payment the settlement is on now posts through the live
  door, dated by Stripe's stored record of the charge, or `paidAt` where there is
  none, and no share is collected until the refunds are in. An
  earlier payment has no door that could post it. Its receipt must be in the
  journal already, told by its own cash leg and never by its key. Otherwise the
  group is left out (`GROUP_PAID_AGAIN`).
- **A card payment made too late for anyone** is given back whole and leaves the
  settlement `REFUNDED` with no joiner, or only ones whose place is free. It has no receipt to post, and the group
  is judged on its earlier payment, or has nothing to post.
- **A card refund** names no debt: the app kept its row with no key. A joiner's
  closed debts and recorded refunds on one card payment are paired only where
  they pair one to one with no two amounts equal. $15.00 twice is
  `GROUP_REFUND_NOT_RECORDED`, and so is an old combined refund (before #3653).
- **A bank share** is paid back by the organiser's one hand-back. Its stored
  shares must match the old ledger's refund lines to the cent. It counts as paid
  only once an officer completed it, though the old ledger has it as refunded
  from the cancel.
- **The judgement** takes each joiner's share of the receipt off before comparing
  cash, because that cash leg names no booking, then reads the group census.

One joiner who cannot be proved leaves the whole group out, named, with their own
reason. Half of one payment is never posted.

#### A member's account credit

A booking says what credit paid for it, and the credit says which bookings it
paid, so neither is proved alone. The members, bookings and paid groups that
credit rows tie together are one transaction: every booking's steps up to its
refunds, then the credit, then the cash, then one judgement. A booking with no
credit never waits for this.

- **Order.** The rows the journal lacks post through the live doors (R09, R10,
  R11, R22) in the app's own use order, each on its own day. A credit has to be
  older than the spend that takes it. What earlier credit has left is read as it
  stood then, so what is undone later does not count.
- **The cap.** The charge stands at today's figure by now, and a spend may have
  been larger before a reduction. So a spend is capped at the most the charge came
  to from its day on, and what came back from the booking since. What then stands collected above the charge passes only as
  far as the charge was cut after the credit's own day. Cash collects last and
  never more than is owed, so it is not given that allowance.
- **Left out.** A row no door can take keeps that door's reason
  (`CREDIT_SKIP_REASONS`). Its booking is left out with every credit row on it, and
  each later row that needs one of those. The booking is in the trial's journal by
  then, so the transaction is rolled back and run again without it until nothing
  more fails. Two faults are not narrowed to one booking: a refusal at the final
  save, and an error no rule names on a credit row or a group's payment, list
  every booking of the subject with that reason. A give-back that fails after a
  spend on its booking posted leaves out that booking alone; rows that failed
  after it are judged by the next try, with all of that booking's credit held.
  A left-out spend holds what it took, so no later one is shown that credit.
  Where which credit it took is not known, every credit it may have taken is
  closed to later rows. A write-down left out and then undone on the same Xero
  note holds nothing. A whole grant is not taken back while a left-out row holds
  part of it.
- **Nothing to post.** Credit spent on a booking with no sale in the journal, and
  all of it back, never left the credit it came from, and is a note. So is credit
  on a booking not paid yet.
- **Judged by** the credit census's comparison and the app's own balance
  (`getMemberCreditBalance`), to the cent. Any gap lists the member, and leaves out
  every booking their credit touched where no row explains it.
- **Merged members.** A merge moved the rows and each lot the journal held, so old
  credit posts in the kept member's name. Credit on a booking whose charge is still
  under the other name is `merged member`.

Four limits. A booking cut before the old ledger kept lines is charged its later
price from the first day. More credit than that stays listed (`over the live
charge`), unless the rest was given back on the booking: $180.00 spent on
$200.00, then a guest taken off for $50.00 back, is listed. A grant from before officers chose an account is shown as goodwill,
as the owner decided for its Xero note, and the list says so. An old deduction
that names no credit, where two could have paid it, is listed. Before #1641 a
card booking with credit on it was charged its full price by card too (the
owner's open question Q3 on #4521): that booking stays left out, with its credit,
under the old ledger's own reason, and the run never answers it.

#### Old subscription bills and joining fees

M9 part 4a adds the bills the app made before M7, and the joining fees invoiced
before it, to the same trial run
([`MAINTENANCE.md`](../MAINTENANCE.md#old-subscription-bills-and-joining-fees-in-the-trial-run-4521-part-4)).
A bill of this kind has its `MembershipSubscriptionCharge` row, so R18 posts
from the frozen row as it does live. What was paid on its invoice is held only
in Xero (owner decision, 1 Jan 2027: read it from Xero). The read is a separate
command for the live site (`old-membership-invoice-read.ts`), because a copy
must never renew the live site's Xero sign-in. It writes a private file, and the
trial reads only that file. The file also holds the month the club's financial
year ends, because the cover rule needs it and looking it up can ask Xero.

One family's season is one transaction: every bill joined by a season row both
covered, or by an age-group change. The order, each entry on its own record's
day:

1. Each bill's R18, oldest first, with the voided bills it replaces taken out.
   Where the newer bill was posted live, it found nothing to take out then, so
   that step is run for it now (`withdrawReplacedVoidedCharges`). Without it a
   $115.00 bill voided and billed again at $92.00 would be owed at $207.00.
2. R07 for the payments on each invoice, by the body a live read runs. One dated
   after the bill was marked paid by hand waits until after step 3, so it is held.
3. A close as already paid. Then, in the order of their own days, R08 for a
   payment marked by hand, on the day the last of the family was marked, and R20 for what a cancellation or an age-group change
   let off.
4. The cover rule of `INV-MONEY-062`, for every season, from the invoices as
   read. It is today's answer, so it is dated today.
5. The deferred checks, then the subscription census of exactly those bills
   with nothing excused for its age. One fault leaves the whole season out.

A bill is posted only from an invoice the file proves: read, with payments that
add up to the amount paid, in the club's currency, for the bill's own amount,
each payment dated, credited by exactly what the app recorded letting off, and
no older than what this database has recorded of it since (a payment or a void).
Anything else is listed (`AMOUNT_NOT_HELD`, `INVOICE_AMOUNT_DIFFERS`,
`CREDITED_IN_XERO`, `PAYMENT_DAY_UNKNOWN`, `LET_OFF_DAY_UNKNOWN`,
`SETTLED_DAY_UNKNOWN`). A joining fee
is R19 at the amount its invoice link recorded, on the day the invoice was
sent, then its invoice's payments or void; a link with no amount is listed
(`NO_STORED_AMOUNT`), and so are one invoice linked to two members
(`INVOICE_LINKED_TWICE`), a link a merge or a deletion turned off that no fee
names (`LINK_TURNED_OFF`), and a live link the member's own fee does not name
(`NO_FEE_NAMES_IT`). An old exemption carries no money and is not posted.

Left for part 4b (Sekreton ALP-1495): a season row on a Xero invoice no
bill in the app names, even where the row has since moved to another bill, been
cleared or been deleted, or marked paid by hand with no bill. The trial counts them
(`WAITS_FOR_4B`). It asks every season and joining fee link, on or off, so each
invoice is posted, listed, or already recorded as voided or as something else. The run that saves (part 5) must read Xero afresh first.

## 9. Bug-scenario acceptance matrix

Every original triage scenario remains an executable acceptance requirement,
even if a narrow fix has since shipped. This table is the complete 33-row list
from [#4461's test-list comment](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4461#issuecomment-6415525566),
which [#4451](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4451)
identifies as “removed by the ledger switch”, plus
[#4488](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4488), added
later (owner, 28 Oct and 11 Nov 2026). A rule makes the erroneous
representation impossible only when its writer, constraints, source links and
rendering are active and its test passes; this design closes no bug by itself.

| Bug | Scenario required | Posting rule and structural reason |
| --- | --- | --- |
| #3879 | Cancelled-booking credit restore stays a restore whatever its date | R10: original-application link and `RESTORE` event kind, never a date-based cancellation-credit classifier |
| #3911 | Voiding an edit credit on an unpaid bank booking leaves it unpaid with no cash | R07/R23: reverse only the identified application; no Bank receipt exists to count |
| #3992 | One change fee appears on one document after primary void/reissue | R03: unique fee component and section 7's signed live coverage; replacement transfers coverage, never creates another fee |
| #3993 | A card-refunded reduction creates one credit and no nightly missing-credit finding | R02/R05/R12: one reduction/refund identity; composite document coverage prevents two credits and the coverage monitor sees the same manifest |
| #4051 | Retried late-capture note counts once; voided note stops counting | R24/R23: exact source/manifest identity, terminal tombstone and signed coverage, not succeeded-operation sums |
| #4069 | Unpaid bank amount stays owing regardless of booking status | R01/R07: derive obligation outstanding from charge minus applications; operational booking status cannot zero AR; until then the one cash-cover reader ([paid-from-cash.md](paid-from-cash.md)) answers it, and M11 extends that reader |
| #4200 | Inbound void and new refund-note recording finish without deadlock or loss | R23 and section 3's common business-row-before-object order; journal and coverage outcome commit under one guarded claim |
| #4219 | Outside spend writes credit down and releases booking credit as owed | R22: exact release plus lot write-down in one transaction, unchanged free balance, no duplicate Xero grant |
| #4279 | A repair losing its claim after a void cannot leave a live link | R23: object-head terminal check and guarded export completion; returned id is evidence, not active coverage |
| #4284 | Two equal simultaneous refunds settle their own debts consistently | R12/R14: exact obligation/application ids, no amount/time matching or unstable ordering |
| #4286 | Hand-made Xero refund-request note is recorded once and clears finding | R23: exact task/manifest adoption through the inbound door; coverage rather than another refund posting clears the monitor |
| #4292 | Bank group child refund credits the combined invoice once | R15/R14: child obligation traces to organiser receipt and combined charge coverage, not a child invoice |
| #4315 | Bank edit hand-back counts as refunded only after payment | R05/R14: payable at entitlement, Bank leg only at evidenced completion; note arrival cannot pay it |
| #4322 | Hand-refunding card money never received by Xero creates no booking-invoice credit | R24/R12: no coverage of that receipt means no credit against that invoice; preserve legacy record-by-hand handling. Interim classifier `findCapturesXeroNeverReceived` until M15 (#4527); proof `unreceived-capture-refund-note.realdb.test.ts` must stay green |
| #4324 | Kept 8000-cent change capture appears once on its change invoice | R03/R24/R06: exact change obligation and receipt application; no second kept-charge invoice where already billed (`INV-PAY-144`) |
| #4328 | Several bank refund notes summing to refunds show no mismatch | R14/R23: sum distinct signed coverage/application components, never compare each note to a whole-payment total |
| #4336 | Old live reading cannot revive a voided refund note | R23 and section 6: terminal tombstone before timestamp comparison |
| #4347 | Old reading cannot revive/count a voided account-credit note | R09/R23: same object-head terminal rule; grant liability and document coverage stay distinct |
| #4362 | Fully-credit-paid or zero-priced booking posts charges and balances zero | R01/R10: charges are independent of cash settle; credit applies equal liability, explicit zero event needs no fake receipt |
| #4369 | Failed card refund then bank hand-back shows Stripe return and separate bank payment | R13 reverses the card refund; R14 pays the same RP by bank; section 7 renders #4361's reversal plus bank note. The current queue (10 Nov 2026) reverses the covered cents and queues the bank note on this close; M13 must still render that reversal and that bank note from the ledger |
| #4370 | Later Xero note cannot make failed card refund count again | R13/R23 and ownership: Stripe owns card cash; Xero changes coverage/applications only |
| #4380 | Late 5000-cent capture/refund on cancelled booking leaves matching Xero pair, net zero | R24/R06/R12: matched source pair and per-capture manifest; no unrelated cancellation invoice credit |
| #4381 | Paid-another-way close records kept 8000-cent change once on invoice already billing it | R24/R14: distinct retained receipt and bank hand-back with exact obligation/coverage; no repeated change revenue |
| #4382 | Kept capture survives a failure after the keep step | R24: keep decision, posting and export intent are atomic; durable manifest resumes missing provider step. The current queue (#5010, #5220, 21 Nov 2026) commits a retired change invoice's revival, its unpaid receipt and a refusal's captured stamp with the keep; only the officer's email follows the commit, best-effort, so a crash between them leaves the stamp unannounced |
| #4383 | Refund note for 8000-cent capture with 5000 recorded never exceeds recorded slice | R12 and section 7: source-specific 5000 coverage cap; remaining receipt/refund pair requires its own proved export |
| #4391 | Voided request note reverses once and asks the treasurer once | R23: unique reversal of provider-owned application/legacy fact and unique conflict task; independent cash is not silently reversed (section 10) |
| #4413 | Repaired invoice for unpaid supplementary request reaches Xero unpaid | R02/R25/R07: charge exists, receipt does not; rendering cannot infer payment from booking status |
| #4431 | Manual credit has one note at approval and spend uses it | This patch queues that note on today's `MemberCredit` row. The ledger render replaces the queue, adopts `xeroCreditNoteId` and the `ADMIN_GRANT_CREDIT_NOTE` link, and does not raise another note. |
| #4434 | 8000-cent capture with only 5000 room is recorded fully across correct invoices | R06 plus section 7: applications/coverage sum to 8000; 3000 cannot disappear into an AmountDue clamp |
| #4435 | Crash retry records its own receipt despite sweep using same reference | R06/R07: capture/payment source id and manifest identity, not shared invoice reference/amount |
| #4444 | Card refunded display retains earlier edit credit after any later Xero event | R12/R23: compatibility display sums distinct cash and application components; later snapshot cannot overwrite another source's posting |
| #4447 | Removing an allocation lowers its contribution to refunded display | R23: exact application reversal; independent cash-return component remains unchanged |
| #4449 | Cancel racing bank settle sees invoice-correction contribution | R04/R07/R23: common locking/claim transaction commits source application, projection and settlement together; cancel re-reads after locking |
| #4488 | Card refund shortfall paid back by bank survives the lost card refund failing late | R05/R12/R13/R14, on a 30000-cent booking paid 20000 by card (A) and 10000 by bank (B): the shortfall's 10000 debt is raised at the cancel and paid by its R14 from B's receipt, the dead card refund's 20000 debt by its Paid another way close on A, so 30000 goes back by bank; the late 20000 refund's R12 posts unapplied and its R13 reverses it once, reopening neither debt, and the card capture funds no further refund (`member-money-card-shortfall-late-refund.realdb.test.ts`) |

## 10. Decisions

The scope, two-way direction, ledger-first priority and bank-transfer method
were settled on 27 Oct 2026. The narrower choices D1–D3 below were decided by the
owner on 28 Oct 2026 (decision pop-ups in the Sekreton orchestrator session,
[recorded on #4461](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4461#issuecomment-6472136228));
D4 was decided later that day and carries its own record.

### D1. Financial history when a booking is deleted (#4482): keep it

Financial records outlive the booking's operational use. The legacy and new
financial relationships use RESTRICT; a booking that has money is archived or
soft-deleted, never hard-deleted; and immutable economic identities are retained.
Personal-data minimisation and erasure follow the separate retention schedule
(#4457), including the existing decision about copied charge descriptions.
Not taken: a parent-delete trigger, or permitting financial-history deletion.
Delivered by M2 (#4514): section 3's foreign-key paragraph says what each
posted row retains.

### D2. Legacy bank hand-backs inferred from a voided Xero note: keep the cash, ask once

Actual Stripe or officer cash evidence is preserved. Only the voided
provider-owned application, or the legacy note-derived fact, is reversed. An
officer is asked once whether each inferred hand-back really occurred, and
further automatic payout on that obligation is held until they answer. A
confirmed transfer becomes a separately sourced fact, not a revival of the
voided note. No migration may mark legacy void scenarios #4391/#4315 passed by
silently choosing a meaning for "refunded". New views distinguish cash
returned, credit applied and payable. Not taken: applying the legacy "void
undoes hand-back" rule to independently evidenced bank payments.

### D3. Tax and recognition: keep each charge's actual treatment

Each existing charge keeps its actual tax treatment and date. Future treatment
and recognition are club settings, defaulted from the existing Xero document
policy where Xero is connected, and from a global app setting where it is not.
**History must establish the split** (owner): the back-post derives each
historical charge's tax cents from the club's GST registration and the tax code
in force on the charge date, including card charges never invoiced in Xero and
group payments split across places. A charge whose split cannot be derived is
a defect to fix before that cohort activates, never a guess and never a
permanent block. Receipts and refunds post their full known gross cents. The
scope still excludes GST returns and does not assume every adopting club is
GST-registered. Not taken: a new universal tax or recognition basis.
Delivered for future charges by M3a (#4626): section 2 describes the setting
and the split. Back-posting history by the rate in force on each charge date
remains with M9. The Xero tax-type issue
([#4632](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4632))
closed the gap this section originally flagged: Xero's own renders now read
the same schedule, through the same reader and renderer as the journal
(`docs/xero/ARCHITECTURE.md#tax-treatment`, `INV-CONFIG-007`), so the two can
no longer disagree, and `club-tax-settings-write.ts` is the one writer a Full
Admin reaches to record a period (`club-tax-settings-one-writer-census.test.ts`
holds every other path to reads). A club that is not GST-registered can now
have that recorded on `/admin/finance/gst`.

**Which GST is of record when the two round differently** (#5208, owner
decision 18 Nov 2026, Option A): the journal's. It splits a component once;
Xero would round each invoice line, up to half a cent apart per line. New
primary invoices, and since #5473 supplementary invoices and edit credit notes,
therefore carry the journal's tax across their lines (the slice documents
each line's own split plus a residual of at most a cent), behind a live
safeguard that pauses on any line Xero changes
(`docs/xero/ARCHITECTURE.md#the-journals-gst-on-each-line-5208`). The issue does
not assert how GST must be rounded; that treatment is the club's to confirm
with its accountant.

### D4. Member merge: transfer open balances explicitly

Decided by the owner on 28 Oct 2026 ([recorded on #4461](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4461#issuecomment-6479558948)).
When duplicate members are merged, the merge posts an explicit journal transfer
of every open balance from the merged-away member to the survivor, with an
audit trail. M1 posts nothing.

What follows for the journal: merge leaves posted journal rows untouched, so
they keep the merged-away member's id. The debtor says whose balance a row
moved; it is not an actor snapshot, and the database refuses to rewrite it.
The transfer is posted from M3 on, for the balances each step posts: charges
(M3), refunds owed (M4) and member credit (M5). M3b (#4627) delivered the
charges: after the booking-owner move and the sorted `Member … FOR UPDATE` set,
`postMemberMergeTransfer` re-reads every receivable balance the merged-away
member carries and moves each, booking by booking, to the survivor. A door
holding one of that member's bookings makes the owner move wait, so its charge
is in the balances read; a door after it reads the survivor. The transfer posts
no revenue, so it needs no `lock(1)`, which merge deliberately does not take.

M5c delivered member credit. Merge tries both members' credit-ledger keys,
sorted, first in each participant attempt and never waits on them: a busy key
rolls the attempt back to its savepoint, keys and moves together, and merge
retries within its budget, else refuses (`merge_credit_ledger_busy`). After the
receivable transfer, `postMemberCreditMergeTransfer` moves what the journal
holds on each lot whose `MemberCredit` row moved: Dr Credit on the merged-away
member, Cr Credit on the survivor, the same lot, under
`memberMoneyEventKeys.mergeCredit`. Its legs name no booking (a departure from
ALP-594's note): a survivor credit tagged with a restore lot's booking would
lift the survivor's per-booking credit net above zero, which `INV-MONEY-055`
refuses. Posted applications stay on the merged-away member.

M4b gives the survivor CHARGE successors, but not inside merge: merge holds no
Payment row, so it could size a successor from application state that misses
a collection committing beside it. The survivor's first collection posts them
instead, under the Payment row: one successor for the chain's live tip, a
zero-net receivable pair on the survivor sized as the paragraph below says. Posted
debtors remain immutable. Receipt writers take only the Payment row and read
the owner once per call without locking Booking; the next receipt posting moves
any merged-debtor residue explicitly, keyed to its source event, one merge hop
at a time. No Payment lock is added to merge. A refund debt's whole reversal (an
appeal's `release_claim` before ALP-921, a kept late capture, a part to check's dismissal) moves
its merged-debtor residue the same way, to the owner read under the booking row
(#5191).

After a merge, everything belongs to the survivor (owner decision, 27 Nov 2026,
[#5438](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/5438#issuecomment-7201132011)).
When a refund family's D4 successor was posted before that whole reversal, the
reversal of the root R05 would leave the merged-away member owing minus what
was carried on and the survivor's successor owing it. So the whole reversal
then closes the family on the survivor in one transfer under
`refund-successor-close|<reversal>|<tip>`: Dr refund payable on every
successor still owing above 0 (usually the tip alone, but a refund answered on
a middle successor and later failed leaves part of it there), Cr refund payable
on the root for their total. Every member of the family nets 0 and the
merged-away members carry nothing; refund payable moves only between
the family's own obligations, so no member is paid or charged. With no
successor, the reversal alone nets 0 and nothing is closed. The refund census
lists a family left unbalanced before #5438 (`REFUND_PAYABLE_UNBALANCED`, one
row per family with each member's net and whether it is `repairable`), and the
owner-run `member-money:refund-reservations --repair-refund-families` closes
each repairable one the same way, one booking per transaction, idempotently.
`booking-ledger:census` and the nightly money check report the same finding as
an integrity finding, repairable or not (#5668, `INV-PAY-166`).

A successor is only ever posted for the current owner, from the chain's one
live tip, with the face the chain still has to collect: the live charge less
everything collected. Every collection lands on the owner's live obligation.
Faces are not a running balance: a price increase opens no obligation, so a
collection is capped by the live charge, not by its obligation's face. A receipt
a merged-away member's writer deferred is applied there through the credit the
merge chain carried to the owner: the residue move's exact line, or, when a
merge's snapshot netted the receipt into the survivor's balance, a zero-net
`merge-follow` pair on the owner that stands in for it. The receipt census treats
a receipt's own credit and the credits its collection applied as one source cap,
and counts nothing for a reversed receipt.

### M4b receipt posting and catch-up

`postBookingReceipts` records R06/R07/R08 beside each legacy cash writer, only
for bookings with R01. Cash posts in full. Collection is a separate, exact
application to the selected transaction, capped by source room and live charge;
held, duplicate and superseded captures stay unapplied. A ZERO R01 gets its
CHARGE obligation lazily when collection needs one, without another charge.
An officer reversal first reverses the receipt's collection exactly, through
whichever credit it applied (its own line, a residue move's or a stand-in's),
then the receipt itself.
M4b excludes both organiser-share mirrors and later organiser-invoice cash; M6a records them under R15, and M6b what goes back out of them. No legacy decision reader changes.

A writer selects only the instruments it wrote or decided in its own
transaction: the Stripe intent it settled, the bank rows a Xero delivery moved
to captured, the W8 row a close wrote, or the rows an officer settle wrote.
Each receipt's evidence records how it was posted (`postedAs`). A later call
may collect only a `deferred` one, which a saved-card answer posts for its own
settlement to decide. A receipt a catch-up posted, or one its writer chose not
to collect, is never collected from a later hook's state. Who collects:

| Writer | Collects when |
| --- | --- |
| Booking settle (card or officer) | The settle paid the booking |
| Additional capture | The booking, read under the Payment row, is neither cancelled nor deleted |
| Xero receipt | The delivery took the paid arm |
| W7 part payment, W8 close | Always, for the row it wrote |
| Saved-card answer | Never; deferred to the settle |
| Superseded or cancelled-primary capture | Never |

Each hook catches up the payment's other receipts unapplied. The owner command
`pnpm run member-money:receipt-catch-up` defaults to a read-only census;
`--execute` runs one Payment-row transaction per population payment. Catch-up
uses the settlement line's `postedAt`, marked `datedBy: app-record`, without
provider reads. Missing receipts must reach zero before M4c deploys. See
[maintenance](../MAINTENANCE.md#catch-up-and-census-member-money-receipts-m4b).

### M4c card refunds

Each card-refund door posts R05 beside its legacy debt, in its transaction, for
a booking whose R01 is in the journal: one obligation per debt record, keyed
`refund-obligation|<scope>|<id>` (the chain rule). A paid card cancel's face is
its frozen plan; an edit's is the card refund it owes; an approved appeal posts
its concession against approved goodwill first (#4075 keeps the kept fee as
charged); an edit review's, a duplicate or capacity-race capture's and an
approved late capture's are their own debts. A superseded intent's and an
automatic late capture's door defers its R05 to the sender.

Before each keyed slice, `refundPaymentTransactions` reserves it under Stripe's
own key, in a short root-client transaction holding only the Payment row. It
funds the slice from that capture's own receipt, first taking back exactly the
shortfall of that receipt's collection, under its own `refund-uncollect` event
so a released reservation reverses its funding alone. A reservation the same
sender's plan no longer carries is released (SUPERSEDED_KEY); another sender's
open reservation on the same debt is its attempt in flight, left for C3 and C4
to judge. A key whose reservations were all released without a refund (an
appeal re-approved after `release_claim` before ALP-921, a refused key sent again) reserves the
key's next generation, `<key>#<n>`, while Stripe is sent the key unchanged
(within Stripe's 24-hour idempotency window a refund made under it is replayed;
beyond it, the preflight adopts the key's evidence first, `INV-PAY-147`). A
replayed refusal releases nothing again, so that generation stays open until the
same sender's next key supersedes it, or the census lists it for the OPERATOR
release. A key a refund of ours answered reserves nothing: Stripe replays that
refund. A dashboard refund's answer never spends a key (`INV-PAY-176`), because
Stripe made it under no key of ours and a send would be a second refund. So a
slice a live dashboard answer records as paid is refused before Stripe is asked,
whether or not the booking is in the journal, and once that answer is reversed
the slice's next send reserves the key's next generation. A retry replays its claim
only for the same slice; a superseded row's one request, found unused at
Stripe, is reserved again at its new amount. With no receipt, no R05 in the
journal, or a receipt on a member a merge moved away from, nothing is reserved
and the refund later posts unapplied. A broken cap refuses the slice before
Stripe is asked: the committed door stands, the sender throws, the recovery
runner stops the row dead without a retry for the treasurer's "Paid another
way", and a webhook sender holds the capture rather than ask for redelivery.

The cash writer posts R12 once per counted refund, applied only through the
reservation its own key names (the sender's, or Stripe's `refundSliceKey`
evidence), else unapplied. A key arriving later answers an unapplied R12 while
it still counts. R13 reverses the answer, the cash and the answered
reservation's funding once, so the re-send funds again.

A Stripe dashboard refund carries no key of ours, so its answer follows the
one record of what it paid (`CardRefundDashboardAnswer`, #5535,
`INV-PAY-176`). The run that posts it is the one that writes that record: the
automatic answer, an officer's and an Undo each call the cash writer
(`followDashboardAnswersInJournal`) in their own transaction, and any later run
of it on the payment catches up one that missed. A live answer naming a debt
reserves the marked slice as its sender would and answers the R12 through that
reservation. Where an officer said the refund repaid part of a card refund, or more
than one, that is so of each slice it marks, on any of the payment's rows, for the
cents marked there (ALP-1203, `INV-PAY-190`): one answer journal, with a debit and an
application a slice, and what it paid no slice with stays unapplied. The rest of the
card refund is reserved and answered by the app's own send. Undo reverses the answer and its funding once; the R12 stands,
unapplied again. An Undo after the debt's row closed does the same, and the debt
it leaves open is then paid through the row that owes it again
(`card_refund_still_owed_answer-<answer>`), which resolves to the first row's R05. A new answer posts under the answer's next key
(`refundAnswerChain`), so no event is ever posted twice. A run first reverses
every failed refund and every answer no longer given, and posts after, so an
answer that took over another refund's slice finds the slice's key free. A slice
whose debt is not in the journal, or that breaks a cap, posts nothing here: the
officer's record stands and the census goes on listing the refund.

An app refund of unknown outcome can turn up after a dashboard refund was
recorded as paying its slice, when that answer has used its reservation. It
stays unapplied while the answer stands, because the member was refunded twice.
Once every use of its key is a dashboard answer since reversed, it reserves the
key's next generation and answers it, for the same charge and cents only
(`applyLateRefund`). A refund from before M4c, whose key reserved nothing, stays
unapplied.

An answer, and the reversal of one no longer given, are catch-ups: a rule of the
journal that refuses one takes back that step alone, and never stops a refund
being recorded. R12 and R13 are the cash itself, so a refusal of either is the
caller's. A refusal is logged as an error in a run that first recorded or
answered the refund or undid an answer, and for an answer tried after the run's
reversals posted one; otherwise as a warning.

Two limits. An officer whose answer the journal refused sees no sign of it: the
debt record they made stands and is right, only the journal's entry is missing,
and the refund census lists it for the owner, who runs it. And a dashboard
refund whose R12 itself posted applied (`--reconcile`, before #5535, on a refund
with no R12 yet and its slice's reservation open) keeps that application through
an Undo, because an answer never moves cash. The census lists it, with every
other refund whose posted pay its record no longer gives
(`DASHBOARD_ANSWER_DISAGREES`).

A failed refund whose
key's reservation is still open releases it (REFUSED) when the failure is first
seen. A "Paid another way" close posts R14 from the close record, funded from the
allocation's receipts and trimmed to what is open, and closes the row's unmade
slices' reservations (CLOSED_WITHOUT_REFUND); a close whose debt the journal
does not hold posts its bank cash unapplied (Dr AR, Cr BANK). A kept rest posts
one close-out per close record (`refund-close-out:<record>`), a retained
component the census reads against the record's kept figure. A late capture the
treasurer keeps reverses an unpaid, unreserved capture-return R05. A refund
family's D4 successor is posted lazily, under the Payment row, by the first
refund writer that finds the owner moved.

**Expected after M4c, until the milestone that answers unapplied refunds.** A
refund that stays unapplied (a debt raised before M4c, a Stripe dashboard refund
not yet recorded as paying a debt, a refund on a member a merge moved away from)
pays no refund obligation,
so the receipt census's `OVER_COLLECTED` stays listed for its booking: the
capture's receipt still counts as collected against a charge the refund has in
fact given back. The refund census lists the refund itself
(`UNAPPLIED_CARD_REFUND` or `RESERVATION_SKIPPED_NO_RECEIPT`). M4c builds no
general fix.

A rollback across M4c can strand a reservation. `pnpm run
member-money:refund-reservations` lists them, answers those a recovery row marks
made by an exact refund, and releases any other only on the owner's explicit
OPERATOR command ([maintenance](../MAINTENANCE.md#reconcile-and-census-card-refund-reservations-m4c)).

### M4d bank and cash hand-backs

A hand-back the club pays by bank transfer or in cash posts its refund debt
(R05, scope `hand-back`) with the task, then pays it (R14, `hand-back-paid:<task>`)
when the treasurer marks it paid. The payment is funded only from the receipts
that completion placed the money on. A joiner's hand-back paid to the group
organiser onto the child's payment mirror (#3949) is funded, since M6b, from the child's
own credit on the group's receipt; a group settled before M6a has no receipt, so
its R14, by bank, pays the debt funded from none (#5480). An edit review closed onto that
mirror posts as one closed by hand on the ordinary route: its R05 (scope
`review`), then that R14. Cash is never refused for a cap: the applied part
trims to what the debt still has open, and the rest debits the owner's
receivable. A task raised before this milestone has no debt in the
journal, so its payment posts unapplied (Dr receivable, Cr bank or cash).
Dismissing a real bank or cash hand-back asks why and records each answer as
what it is (owner decisions, 14 and 15 Nov 2026, #4516; #5355, `INV-PAY-175`):
"paid another way" is Mark paid's R14; "the member declined, so the club keeps
it" claims the task and closes the debt out (`refund-close-out:<task>`, chain
tip: Dr refund payable, Cr booking revenue gross on the booking's tax anchor,
collected from the receipts on the task's payment), never on an edit's
hand-back (Q3); a pre-M4d task
with no debt but the booking's R01 closes out unapplied (Dr the owner's
receivable, Cr booking revenue), and without R01 nothing posts; a second keep
after a reopen repeats the first close-out's tax split at the same gross;
"raised in error" claims it and withdraws the debt exactly (nothing without a
debt); "not now" posts nothing and leaves the task OPEN, still owed. A reopen
of a kept one reverses its close-out exactly, then the debt is live again; a
reopen an older server left unfinished is finished by the next closure door. A card
shortfall's part to check keeps its dismissal, and a disputed card payment's
hand-back, a cancellation's or a dispute-held edit's, is dismissed once its
dispute is lost, or reduced by a dispute lost for part of it, lost cents counted
once across the payment's hand-backs, oldest first (owner decisions, 15 and 18
Nov 2026, `INV-PAY-157`); each withdraws its debt, or that
part of it, exactly (a part is a Dr refund payable, Cr receivable batch paying
the debt). An officer who puts any such dismissed hand-back back on the queue
posts its debt again, as the dismissal withdrew it (#5197, #5480). An
approved appeal's bank part posts its concession against goodwill first, as
its card part does, so once paid the member owes nothing. One the member declined
is withdrawn, never closed out (owner decision, 26 Dec 2026, #5740): one reversal
of its R05 takes back the concession and the debt together, the card part stays
as given, and revenue is untouched. A late capture the treasurer keeps closes the capture-return debt,
then records the keep: collected against the booking for the cents an invoice
already bills, and a retained component (`kept-capture:<intent>`) for the rest.
Approving that keep later reverses the component before the return posts. The
comparison counts a kept-capture component on the ledger side as the gross it
still carries. No card reservation is taken: the bank payment happens in the
same transaction as the task. A group organiser's hand-back is [M6b's](#m6b-group-refunds-and-hand-backs).

**Census and comparison report v3 (#5185).** Read-only checks over what M4d
posts, for bookings whose R01 is in the journal, with history from before the
journal's first M4d event left to M9; for a joiner's share or raced cash that is
its first M6b debt of either kind. Six classes, defined once with the
refund census and reported by `booking-ledger:census` as integrity findings
that hold its gate: `HAND_BACK_WITHOUT_EVENT` (a hand-back raised with no R05),
`HAND_BACK_PAID_WITHOUT_EVENT` (paid with no R14), `UNAPPLIED_HAND_BACK` (an R14
that paid no debt although the debt is the journal's), `HAND_BACK_OBLIGATION_DRIFT`
(a debt open while its task is closed, or the reverse, or open with no task
behind it), `KEEP_WITHOUT_EVENT` (a kept late capture with no keep) and, from
M6b, `GROUP_HAND_BACK_SHARES_DRIFT` (a group organiser's hand-back whose joiners'
shares do not add up to it), and `UNDONE_HAND_BACK_STILL_POSTED` (#4391: a refund
request's hand-back the club kept after its Xero note was voided, whose R14 stays
live until M10 posts the reversal). Report
v3, identity `JOURNAL_REFUND_PAYABLE`, compares each booking's open refund
payable with what the legacy records still owe back on the debts the journal
holds: each hand-back task whose R05 posted, at what it still owes, and each
open card refund row whose debt is still live (the live end of its chain), at
its slices not yet made, and each late capture held open for the treasurer
whose capture-return R05 posted with no such row, at its task's amount. A refund
that went back without paying its debt (an unapplied R12) disagrees until the
milestone that answers unapplied refunds. A source census classifies every
`ManualRefundTask` creation, so a new raise site cannot skip its R05
(`INV-MONEY-049`).

**M8 PR 1b: Stripe evidence, its classification and the clearing report (#5069).**
The tables (#5014) are filled by the payments cron's `stripe-balance-evidence`
sweep, a pull of Stripe's balance transactions and payouts through read-only
wrappers (`INV-INT-049`); no webhook event is added and no journal row is
posted. A transaction's intent, refund and payout ids come only from its own
expanded source, so which payout carried a capture is not stored: R16 keys to
the balance-transaction component and R17 to the evidenced transfer, and the
clearing report reads a payout's composition from Stripe live.
`classifyStripeBalanceTransaction` is the one classification R16/R17 are to
read: a capture with or without its R06 (`capture:<intent>`) or group receipt
(`group-receipt:<settlement>`, or `group-receipt:<settlement>:stripe:<intent>` for a later card payment on the
same settlement, matched by the intent the receipt's own cash line names), a refund with or
without its R12 (`refund:<refund>`, or the reversal of it for a refund Stripe
failed later), a payment the app did not create, a dispute, a payout, a payout
returned, an adjustment, other; by Stripe id, never amount or time. The
read-only report (`member-money:stripe-clearing`) rolls journal clearing from
opening to closing and proves that clearing legs matched by id, plus every
transaction not in the journal and every fee Stripe kept, equal Stripe's own
movement, and says `INCOMPLETE` rather than balanced when the stored evidence
cannot vouch for the range. Fee and payout postings (R16/R17), the FEE plan kind, key builders
and account coding are M8 PR 2. The fixtures are hand-written; the
owner-captured sandbox recordings this row's dependency names are still owed
before the postings go live.

**M8 PR 2: Stripe fees and payouts posted (#4520).** The payments cron's
`stripe-provider-postings` task, after the evidence sweep and recorded on its
own row so a refused posting never marks the sweep's record, posts R16 and R17
from the stored evidence (`stripe-provider-postings.ts`, `INV-MONEY-056`). The
job ships off: `StripeProviderPostingSettings` with no row, or `enabled` false,
makes that cron row record `disabled` and post nothing, and that is not a
warning. It stays off until the owner-captured sandbox recordings the M8 PR 1b
paragraph says are still owed before the postings go live, and until the owner
settles whether a payout is posted whole and confirms the fee-GST treatment the club has chosen. That treatment is `StripeProviderPostingSettings.feeTaxTreatment`, set by a Full Admin on Finance → GST: the default, and a missing row, keeps Stripe's `tax` component on the fee leg; `INPUT_GST` posts it to the input-GST account only for a fee whose own date falls in a GST-registered period. A club not registered for GST cannot record input GST here. An unregistered period keeps the tax on the fee. Fees already posted are not rewritten. An unreadable GST history refuses a fee and still posts a payout. Saving input GST while postings are already on needs confirmation that the previous version has drained. R16
is a `FEE` batch keyed `stripe-fee:<txn>`: one leg per
`fee_details` component, on Stripe fees or, for the `tax` component when that treatment is chosen, on input GST, either side (a refund can give a fee back), against
one Stripe clearing leg, only once the item's R06 or R12 is in the journal.
R17 is a
provider-fact `TRANSFER`, `stripe-payout:<txn>` once the payout's head is PAID
(manual payouts too, and only a payout created on or after the instant frozen
the first time the postings are turned on, which does not move), `stripe-payout-return:<txn>` for its return once that
R17 is posted. The bank leg carries the payout's amount, so a fee Stripe charged on
the payout itself stays in the clearing report, not the bank. Each fact is
posted at Stripe's own creation time, in its own short transaction, with no
advisory lock; the event key is the only claim. Disputes (#4911), payments the
app did not create (Payment Link payments are listed, not journalled; taken from Sekreton ALP-223's recorded plan, not verified at source) and
fees charged on their own post nothing. The clearing report matches a posted
R16 to its transaction's fee and a posted R17 or return to the payout's own
transaction, adds fees and payouts to the journal roll, and shows the Xero
coding of each leg kind; Bank's `memberReceiptsBankAccount` became a setting
(Stripe Payouts Bank Account) with the interim Xero poster (#4997), which
transfers each payout into it. That poster has its own switch, reads M8's
evidence, posts every fee on the balance (not only the journal's R16 ones) and
transfers the whole payout whatever R17 carries.

### M6b group refunds and hand-backs

Money a group organiser paid in one payment goes back one joiner at a time, and
each amount is a debt on that JOINER's booking (`INV-MONEY-058`, #4518). M6a's
receipt carries one credit per joiner, so each debt is funded from that joiner's
own credit and never from another's. A receipt has no `PaymentTransaction`, so a
reservation stands on the receipt's own source and names its Stripe payment from
the line's evidence; the database checks read it the same way.

| What goes back | R05 | Cash |
| --- | --- | --- |
| A joiner's edit, cancellation or approved appeal, to the organiser's card (`reserveOrganiserChildRefund`) | Beside the recovery row, for its amount after any clamp; scope `modification`, `cancellation` or `refund-request` | R12 from the refund's recorder; R13 when Stripe fails it later |
| The organiser's cancel of a card group | The same, one per joiner, in the plan's transaction | The same |
| The organiser's cancel of an Internet Banking group (#4042) | One per joiner's share, scope `hand-back`, id `<task>:<booking>`, after that joiner's R04 | One R14 per share, `hand-back-paid:<task>:<booking>`, when the one task is completed |
| A joiner's own hand-back repaid to the organiser (#3949) | M4d's | M4d's R14, now funded from the joiner's credit |
| Cash that raced a later invoice's waiver (#4299) | Scope `hand-back`, beside its task | M4d's R14 |
| A joiner's dead card refund closed paid another way | The refund's own | By bank, R14 from the close record; by a Stripe refund on record, that refund's R12 |
| A group card payment that settled nothing | `capture-return`, on the ORGANISER's booking | R06 `capture:<intent>`, then R12 |

**Before Stripe is asked.** Each sender that refunds out of a group's payment
first reserves the refund under the key it is about to send, as M4c does. The
joiners' refunds therefore cannot together exceed the receipt, even when two run
at once: each is held to its own joiner's credit. A broken cap stops that refund
for the treasurer on Stuck States, and the edit or cancellation stands. A reopened
debt is sent again on the SAME key, so the sender, which has just read Stripe and
found no live refund under it, says so, and the key's next generation is reserved.
A combined refund frozen before #3653 pays no one joiner's debt: it reserves
nothing, posts nothing, and is sent as before (M9, #4521).

**A group card payment that settled nothing** (the group was cancelled, or had
moved on, when Stripe took the money) is refunded in full by the webhook. No
payment row holds it, so the journal keeps it on the organiser's booking: in one
short `lock(1)` transaction before Stripe is asked, its R06, its R05 and the
reservation. If the group turns out to be paid by it after all, nothing is owed
back: the settle first takes those three off, then posts the group's receipt. If a
refund had already answered them, both facts stand and the census names the
payment. A payment the group's receipt already names is not recorded this way
either, even after it was refunded in full and the settlement moved to another card
payment.

**A settlement paid more than once (ALP-1367, ALP-1418).** When a card payment has gone
back to every joiner, the group stays open, so a new joiner can be paid for by a second
payment on the same settlement, by card or by bank transfer. Each payment has its own
receipt, once:

- the first, whatever paid it, keeps `group-receipt:<settlement>`;
- a later card payment posts `group-receipt:<settlement>:stripe:<intent>`;
- a later bank payment posts `group-receipt:<settlement>:xero:<invoice>`, named by the
  Xero invoice it paid.

No stored key changes. A payment counts as recorded when any of the settlement's receipts
names it, reversed or not. What a receipt is of comes from its own cash line: the Stripe
intent, or the Xero invoice. A later payment posts only when every earlier receipt proves
it was for another one. Bank cash that names no invoice proves it was no card payment, but
may be any bank payment. Refunds, hand-backs, fees and the group census all use the receipt
of the payment that paid for that joiner. A payment the provider gives no date for is dated
when it settles, whichever key it takes, never by the settlement's paid date, which is then
empty or an earlier payment's.

An invoice voided and raised again has no receipt until one is paid, and then only for the
one paid. Nothing follows a bank payment today: a hand-back leaves the settlement paid, so
the app answers `already_settled` to a card or a second bank transfer. The rule covers both
orders all the same. A later bank payment settled before ALP-1418 has no receipt; the group
census lists it and M9 posts it under these keys.

Until Stripe answers, and again if the refund later fails, report v3 rightly lists
the organiser's booking under `JOURNAL_REFUND_PAYABLE`: the club owes that money and
no legacy row says so.

Nothing the app or staff did with that payment is lost to a crash:

- A redelivery that finds the app's refund already in Stripe records it and does not
  ask again, because Stripe forgets a key after 24 hours. It looks whenever a
  reservation has no standing answer, including one a settle has since released.
- A refund staff make by hand in Stripe pays the same debt, reserved and answered at
  once under a key naming that refund. One already there when the payment is delivered
  is recorded, whether or not anything is left to refund, and the app sends no refund of its own: the officers are told to give
  back whatever is left. A refund it replaces that Stripe failed is taken back first,
  and one Stripe failed while it was being recorded, the app's own included, is taken
  back after. A joiner's own
  refund from the same payment is never read as hand-made: the app stamps a reason on it.
- If staff refunded part and the payment then settles its group, nothing is taken off:
  the census names the refunded part and the rest, which is counted twice.
- A refund Stripe fails before the app recorded making it is refused at the webhook
  while its reservation is open, so Stripe sends the failure again later. The
  payment's own next delivery finds no standing refund, releases that reservation
  against the failed one, and the failure is then accepted.
- A refund an earlier delivery made is recorded before the officers are told of it
  again, so a journal that keeps failing does not repeat that email on every
  redelivery. A refund this delivery made is recorded last: nothing the officers
  rely on waits for the journal.

The settlement's intent binding takes precedence over a conflicting group id in
Stripe metadata. The journal records the answer against the booking that holds
the capture, even if the group has replaced its intent since. An earlier refund
with the app's reason but a different amount or group id is not proof of a full
refund. It follows the manual refund path and the officers check what is left.

Two limits. No cron reads these refunds back from Stripe, so one that fails is known
only by its webhook. A fault that keeps the reservation from being written, other than
a broken cap, sends nothing: the officers are emailed that the payment is not
refunded yet, and Stripe redelivers. Nothing durable records it: the reservation's
transaction rolled back, so the journal holds none of it. If every redelivery
fails, only that email and the error log say the organiser is still owed the money.

When the organiser paid for a joiner through both the combined invoice and a later invoice, the
group cancellation keeps the allocated transaction ids and cents with that
joiner's share. Completion funds R14 from those receipts in that order. The
census excludes the later invoice's part from the combined payment's refund.
An individual hand-back also follows the original share row back to the group's
receipt. A share with no allocation keeps the original group-only treatment.

**A hand-back whose shares do not add up** to its task posts no R14 when it is
completed, because nobody can say whose money went back. The bank payment itself is
recorded as before, and `GROUP_HAND_BACK_SHARES_DRIFT` lists it. Dismissing a
group organiser's hand-back is refused (`INV-PAY-124`); dismissing raced cash
posts nothing and leaves the debt open, so the census goes on listing it
(owner decision on #4516).

**The group census** (`member-money:receipt-catch-up`) adds six classes:
`GROUP_CHILD_COUNTED_TWICE`, `GROUP_REFUND_EXCEEDS_RECEIPT`,
`GROUP_REFUND_WITHOUT_OBLIGATION`, `GROUP_REFUND_BEFORE_RECEIPT`,
`GROUP_CAPTURE_SETTLED_AND_REFUNDED` and `GROUP_CAPTURE_COUNTED_TWICE`
([maintenance](../MAINTENANCE.md#catch-up-and-census-member-money-receipts-m4b)).
A refund owed between M6a's deploy and M6b's has a receipt and no R05, so it is
listed. A group settled before M6a has no receipt, so its refunds post unapplied
and are listed for M9, as the owner decided for M6a. No Stripe request, Xero
document or share changes, nor any email to a member or organiser. The officers
get two new emails about a late group payment, for the two refusals above, and the
one about a failed refund now says to look in Stripe first.

### M5a member-credit engine

A lot is the `MemberCredit` row that created it, and the journal holds one
liability per lot and member (`INV-MONEY-054`): its credits less debits, never
below zero, refused by the store as C5 under the member's credit-ledger key.
The builders (`internal/credit-plan.ts`) take each spend's lot slices from the
caller and never order lots; `CREDIT_LOT_USE_ORDER` stays the only order. An
application's receivable leg names the lot that paid it, so a give-back can be
held to returning credit to that lot, and a grant or restore must credit a lot
with no posted line. A grant's credit leg names no booking; an application, a give-back and a restore
name theirs, so a booking's credit legs net to what is still applied to it and
a give-back or restore can never return more. The store refuses a credit leg
with no booking in an application, a restore or any batch reversing an
application, and credit put on a lot by any kind but a grant, an application,
a restore, a reversal or a member merge's `TRANSFER` (M5c). A restore is a
`CREDIT_RESTORE` on a new lot, linked to each applying row it restores, never a
give-back row (`INV-MONEY-055`); the link records where the credit came from,
and the booking cap bounds the amount. Reversing a restore leaves those links,
so the rows cannot be restored again. The verifier reads the journal into the
same facts and decides them with the store's rules, adding the finding
`credit_batch_shape`.

What backs a lot stays outside the journal, where #5527 put it:
`MemberCredit.xeroCreditNoteId` (a credit note),
`XeroCashCredit.appReceiptMemberCreditId` (the overpayment the app creates for
an own-money grant) and `MemberCredit.xeroCashCreditId` (a converted Xero
overpayment or prepayment). An own-money grant debits `BANK` (received in the bank) or
`STRIPE_CLEARING` (received by card) from one map keyed by the receipt account the officer chose. `BANK` maps to
`memberReceiptsBankAccount` while #5527's receipt uses
`memberOwnMoneyReceiptAccount`; the export milestones settle which the leg
reads, and adopt the app's overpayment rather than render a second document.

M5b posts the app's credit writers through those plans. A cancellation or a
price cut held as credit (R09) debits the booking's receivable, and only once
that booking's charge is in the journal. A later call that finds the same
reduction credit does not post it again. Credit applied to a booking (R10)
spends grant lots in `CREDIT_LOT_USE_ORDER`, each for what the journal still
holds; an older grant lot the journal has never seen blocks the row rather
than being skipped. A give-back row is not a lot: the journal credits the lot
the application spent. A give-back releases the posted applications oldest
first. A cancellation's restore links each applying row and no give-back.
The late internet-banking capacity cancel passes its journal into that
restore, and a refund task's credit hand-back passes its journal into the
give-back. Opening credit and an age-up are both R11 goodwill, told
apart by `classification` (`opening` or `age-up`); an age-up has no person's
approval, and a system approval is refused for any other grant. A row the door
cannot take whole is left unjournaled, its `credit:<id>` or
`credit-restore:<id>` key unused, and the booking-ledger census names why.
An application also stays unjournaled when a give-back on that booking was
never journaled, or when posting it would collect more than the live charge,
so the confirmation is not refused. After a member merge the journal still
names the merged-away member, so an application whose charge names another
debtor or has a successor, and a give-back over another member's posted
application, are skipped too (`merged member`); a restore asks the store's
own link rule and skips where it would refuse. Nothing already written is
back-posted here. The owner decided on 30 Dec 2026 that v0.16.0 is released
first and the full ledger history follows in a later release
([record](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4480#issuecomment-8204358528)).
The option chosen named credit as part of that history, as the body of #4517
records, so the credit rows written before M5 are M9's to post. There is no
separate credit catch-up command.

A refund already owed and then given as credit has one app path, a cancelled
imported booking's (`giveImportedRefundAsCredit`). It posts two batches in one
transaction: R09 from the receivable (Dr receivable, Cr credit), and the exact
reversal of the refund debt (Dr refund payable, Cr receivable). That pair is
the accepted form of R09 from refund payable: it nets to Dr refund payable, Cr
credit, so a $100.00 refund ends at receivable nil, refund payable nil and
member credit $100.00 (`booking-import.realdb.test.ts`).

### M5c remaining credit writers

M5c (#4517 PR 3) posts the writers M5b left through `credit-posting.ts` and
`credit-write-downs.ts`. When a row cannot be posted, its credit write still commits.
Both modules and the census decide a skip with the same pure rules
(`credit-skip-rules.ts`), from lots and applied rows `credit-posting.ts` reads.

- An officer's approved grant (`reviewAdminAdjustmentRequest`) is R11, funded
  as the request says: goodwill, the member's own money in its receipt account,
  or a converted Xero overpayment, debited to `CONVERTED_CREDIT_FUNDING_ACCOUNT`
  (`EXTERNAL_CONTROL`). No design row names that account; it is the M5c lane's
  choice, re-mappable through the one constant.
- An approved deduction posts each reserve row from the lots it came from: a
  noted line's exact reserved shares (even when several lots share a note), a converted document's lots, or the other lots in
  `CREDIT_LOT_USE_ORDER`. R11 says a "Debit reverses identified grant legs or
  posts the approved write-down against its documented counterpart", so each
  lot is credited by `creditDeductionCounterpart` of the account its posted R11
  grant debited: a goodwill or converted-document grant leg is reversed; an
  own-money lot's bank leg is not, since no cash leaves and the money stays on
  its Xero overpayment, so it goes to `CONVERTED_CREDIT_FUNDING_ACCOUNT`; a lot
  with no posted R11 grant (R09, a restore) goes to
  `CREDIT_DEDUCTION_COUNTERPART_ACCOUNT` (`GOODWILL`). The last two accounts
  are the lane's choices, since R11 names neither.
- A cancelled deduction, an undone outside spend and an own-money withdrawal
  reverse whole posted batches, sourced to the undoing row
  (`reverses:<row>`); a deduction restore row so sourced is not an unposted
  lot. An undo no whole batch matches skips (`unposted write-down`,
  `partial un-spend`). The census judges each such row by the door's own rule:
  an own-money withdrawal and an opening reversal by `grantReversalSkip`, a
  noted deduction by the reserve's per-lot caps (`slicesFromReserved`). Where
  several lots share the note the split is not stored, so the census reports
  `over remaining` unless every lot still holds the most the reserve could have
  taken from it, a stated limit. A cancelled deduction's restore row does not
  name its original debit, so the census reports `unposted write-down`, the
  door's word; where a merge moved that debit the door says `merged member`,
  which the census cannot tell apart.
- R22: the converge gives the booking's application back (R10, origin XERO),
  then writes the note's lot down, only if that give-back posted; the mirror
  writes down and undoes the same lot. The census checks that lot, not the
  member's total balance, and identifies a skipped paired give-back. Xero
  repairs post a negative row as an application and a positive one as a
  give-back, origin XERO.
- Member merge: the D4 credit transfer below.

After a merge the survivor's applications from moved, posted lots, on bookings
whose charge names the survivor, post, and so do their give-backs. Open
applications from before the merge and their give-backs, bookings whose charge
names the merged-away member or has a successor, restores of the merged-away
member's applications, and moved lots the journal never saw stay skipped for
M9 (`merged member`, `older unposted lot`).

### M5 credit reports

Two checks close M5 (#4517). `member-credit-writer-census.test.ts` lists every
`memberCredit` write under `src/` as posting, with its door, or metadata-only,
with its columns; an unlisted one fails.

The conservation report is a section of `pnpm run booking-ledger:census`, in the
same read-only snapshot as the list of unjournaled rows, rather than a command of
its own (`credit-balance-census.ts`). For each member it takes the sum of their
`MemberCredit` rows, less the rows the journal has never recorded (waiting for
M9), and compares it with the journal's `MEMBER_CREDIT` balance; anything left is
`MEMBER_BALANCE_UNEXPLAINED`. It also lists `ROW_CENTS_DIFFER` (a row and its
events disagree), `JOURNAL_LOT_WITHOUT_ROW` and `LOT_ON_ANOTHER_MEMBER`. None
holds the gate before M9. A spend row does not store which lot it drew on, so
what `MemberCredit` has left on one lot cannot be compared: a stated limit.

### M7 subscriptions and joining fees

Owner decisions on #4519: a new bill for a season whose unpaid invoice was voided
replaces the old debt (10 Nov 2026); M7 ships whole (18 Nov 2026); and, on
31 Dec 2026, subscriptions bill in the app only while Xero is off, cash on a
charge closed as already paid stays held for the member, and a part reduction is
split in proportion; and a voided bill's debt clears while another live or paid
invoice covers everyone on it (ALP-1396). The rules are `INV-MONEY-060`,
`INV-MONEY-061` and `INV-MONEY-062`.

- **Keys.** R18 is named by the charge, R19 by the member, R07 by Xero's payment
  id. R08 uses a reversal chain, so no key holds a clock, and a charge has one live
  hand payment, plus its top-up where a payment beside it was deleted. R20 is named by the cancellation participant or the age-up
  adjustment.
- **Clear and return.** A covered voided bill's R18 is reversed exactly, and a return
  reverses that reversal, so the number of journals in the chain says whether the
  charge stands. A bill partly let off is withdrawn instead, under a chained key.
- **Receipt and collection are separate events.** A close can then let go of the
  cash without reversing it, and an unmark can still reverse it later.
- **Reductions.** R20 takes whole components out and charges what is left back
  under the tax code first posted, so net and GST stay exact for each component.
- **Member merge.** D4 moves the balance. A later collection opens a successor
  obligation for the new recipient. An exact reversal repeats the old name and has
  its balance carried over in the same transaction.
- **Held cash.** It is a credit on the member's receivable that no application
  uses. Nothing puts it to a later bill. When a payment is reversed, the same open
  charge's held cash takes its place, so a payment deleted and entered again in
  Xero settles whichever is read first.
- **The census** (`member-money:subscription-census`) takes the deploy time from
  the operator and never guesses it.

- **Joining fees** (ALP-1394, `INV-MONEY-063`). Each has a row of its own, so its Xero
  payments (`joining-fee-xero-receipt:<organisation>:<payment>`), its void and a later
  officer invoice run through the subscription engine (`charge-posting.ts`), told which
  kind of charge it is by a `ChargeSubject`. A bank transfer recorded with Xero off
  (M14) uses the same row and door.

Not in M7: withdrawing an app-only bill confirmed by mistake, taking cash for a
joining fee in the app, and history from before the deploy (M9, #4521).

## 11. Proposed children, in shipping order

The owner approves this design before these issues are filed or built. Labels
M1–M18 below are local proposal ids, not issue numbers. Each row can remain on
`main` indefinitely with a complete outcome; inactive posting/verification is
useful evidence without requiring its consumers to ship simultaneously. A row
that names existing work updates that work's contract after approval rather
than opening a competing implementation lane.

| Order / proposed title | Scope and independently shippable outcome | Dependencies | Risk |
| --- | --- | --- | --- |
| M1 — Protect and verify balanced member journals | Add inert journal/events/applications/source bridge, balance/seal/mandatory-link constraints, account registry, grants and verifier; prove direct SQL refusal and no late batch extension. Extend #4453 provisioning. | Design approval; D1 (decided: RESTRICT and archive) for deletion contract; #4453 available | High: schema/security |
| M2 — Retain ledger history across booking deletion | Deliver chosen #4482 solution for old booking lines and new financial parents; update archive/erase flows, retained identity and adopter notes. Prove every parent DELETE/UPDATE route. | M1, D1, approved retention compatibility | High: lifecycle/schema |
| M3 — Post payable booking charges and edits once | R01–R04/R21 with existing line/source bridge, draft/quote boundary, bank-transfer-before-settle charges, fees and promotion evidence; organisation debtors for organisation-owned bookings; D4's member-merge transfer for the balances it posts; comparison report, no reader change. | M1, D4 (decided) | High: prices/lifecycle |
| M4 — Post captures, refund obligations and exact cash answers | R05–R08/R12–R14/R24, provider-status reversals, durable attempts and application caps; preserve #4361 holds/answers/keys and markers; D4's member-merge transfer for the refunds owed (M4) it posts. Keep old decision projections. | M1, M3; reconcile current #4361 children; D4 (decided) | Critical: payout/double-pay |
| M5a — Member-credit engine, inert | Pure R09–R11/R22 plans taking the caller's lot slices; the store's per-lot cap (C5) and member credit-ledger key assert; restores linked to their applications; verifier findings `credit_lot_overdrawn`, `restore_without_application` and `credit_batch_shape`. No door posts (`INV-MONEY-054`, `INV-MONEY-055`). | M1, M3, M4; #5527 | High: credit/money |
| M5b — Post the app's credit writers | R09/R10 from `member-credit` give-backs, applications, elections and restores, slices from `CREDIT_LOT_USE_ORDER`; opening and age-up lots classified; a row the door cannot take whole stays unjournaled and the census names why. No back-post: older credit is M9's (owner, 30 Dec 2026, [record](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4480#issuecomment-8204358528)). | M5a; #3879/#4347 | High: credit/money |
| M5c — Post approvals, outside spend, repairs and merge | R11 grants and debits (own money and officer deductions), overpayment slices, R22 outside spend, Xero-origin R10 repairs and D4's member-merge transfer of credit lots. | M5b | High: credit/money |
| M6 — Post organiser receipts and child obligations | R15 with combined invoice/source coverage, one cash receipt and frozen child applications/refunds; prove group sums and avoid child double counting. In two parts: M6a the receipts, [M6b](#m6b-group-refunds-and-hand-backs) the refunds and hand-backs. | M3–M5 | High: group settlement |
| M7 — Post subscriptions and joining/member fees | Built as [M7](#m7-subscriptions-and-joining-fees). R18–R20 from immutable snapshots, family recipient/coverage, manual-paid/cancellation behaviour; local charge evidence works without Xero delivery. | M1; M4 for settlement adapters; D3 before tax activation | High: membership/money |
| M8 — Record provider fees and clearing transfers | R16/R17, source-identity fee/payout evidence and reversal, settings/account coding; clearing report without bank-reconciliation UI. | M1, M4; #4908: the provider transports and owner-captured `recorded-sandbox` fixtures before provider activation (#4460's fakes alone do not meet it) | High: provider/accounting |
| M9 — Prove and back-post the complete journal | R26 dry-run/apply tool, exact adopted provider coverage, missing-source report and structural/legacy parity census, owner-run command card and tested rollback reconstruction. Includes the credit rows written before M5, moved here from #4517 (owner, 30 Dec 2026, [record](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4480#issuecomment-8204358528)). No read switch. For group payments (ALP-1367) the dry run reads both receipt keys against each receipt's own payment evidence and the frozen shares, skips a payment already covered, lists what is missing, ambiguous or different, and posts only a proven gap under the same rule. It never places old cash by the settlement's latest payment. | M2–M8; D3; discharge original #3584 history blockers | High: historical money |
| M10 — Route every Xero member-money change through one door | Versioned inbox/object heads, ownership registry, echo/stale/void handling, outside-spend/reversal and tasks; cohort activation plus old-worker drain and journal-derived compatibility. Remove replaced recount mutations. | M4–M9, D2/D3, per-pair proofs run through the #4908 transports (the #4460 fakes behind the app's real clients) | Critical: inbound authority/concurrency |
| M11 — Establish #3584 reader projections and parity | Shared pure statement/balance/store and golden corpus, extend existing parity census to journal accounts without moving a surface. | M9; existing whole-history `GATE_OPEN` | High: reader correctness |
| M12 — Move #3584 surfaces in their approved order | Separate reader PRs: officer panel, member panel, history, confirmation, finance, modification email and data export. Preserve blueprint pins, instrument reads and approval rules; each surface reverts alone. | M11; each surface's parity/decision gates; M10 before exposing newly accepted inbound facts | High: member-visible money |
| M13 — Render all Xero member-money documents from manifests | Fold #3585 into pure rendering/coverage/adoption for bookings, groups, credit, subscriptions, fees and Stripe events; the Stripe fee/payout family adopts the interim poster's documents (#4997, section 7). Ship separate document cohorts with legacy-key continuity and complete round-trip proof. | M9–M11, M10, #4908 (round-trip proof through the app's real clients over the #4460 fakes), D3; relevant #4361 stage approvals | Critical: external accounting |
| M14 — Receive internet-banking payments without Xero | Configured bank details, stable unique references, finance permission/audit receipt workflow, partial receipt and duplicate/source association; journal-derived status and member instructions. No statement/invoice sending engine. | M4, M7, M11 and applicable M12 views; independent of M13 | High: money/auth/UI |
| M15 — Move the remaining financial decision inputs | #3586 blueprint's C5b/C6b/C5c scopes: extra screens/SQL, Xero non-line amounts, refund/cancel/ask decisions, diagnostics, backup sentinels, operator tools; one cohort per PR, preserved collection policy and exact legacy-case resolution. | M10–M13, all relevant reader proof; reconcile #4361 exact-answer migration | Critical: decisions from money |
| M16 — Stop writing mirrors and retire reconstruction | #3586 stop-writing release: compatible nullable/ignored columns, remove writes and mirror-only guards, contract census, remove drained repair arms, executable reconstruction/downgrade rehearsal and operator rollback records. | M15 deployed/drained, M14 behaviour covered or no old IB dependency, all source/repair inventories closed | Critical: blue/green money |
| M17 — Drop six obsolete money columns | #3586 contract release, migration ledger/rollback, old-client rehearsal; no unrelated transaction-field or build-up deletion. | M16 deployed, old colours drained, owner timing | Critical: destructive schema |
| M18 — Retire drained compatibility and legacy backfills | Remove old writable credit/booking compatibility plumbing and obsolete repair/backfill exports after proving zero callers, unresolved legacy operations or rollback dependency; retain posted history and coverage monitor. Further schema contracts are separate later releases. | M17, closed rollback window and per-module evidence | High: cleanup/data retention |

M3 ships as three PRs (the plan on #4515): M3a, the posting command (#4626,
delivered); M3b, the confirmed population bridged one-to-one with comparison
report v1 (#4627, delivered); M3c, bank-transfer charges before settlement with
report v2 (#4628, delivered). M3 closes when M3c merges.

M12 is the existing explicitly multi-PR reader programme; M13 and M15 likewise
split by complete document/decision cohorts when filed. Each PR must have one
bounded owner-approved issue scope, independently useful output and its own
rollback. The ordering does not authorise parallel writers on a shared financial
invariant. No bug waits for the ledger. The owner decision of 11 Nov 2026,
recorded on [#4898](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4898):
"every formerly parked Xero and payment bug is released. Each may be fixed now,
ordered by harm, ahead of the ledger steps." Section 9's scenarios remain
acceptance tests the new writers must pass through PostgreSQL and the #4460
fakes, behind the #4908 transports.

## 12. Related references

The current implementation remains governed by its existing invariants until
an approved child updates them in lockstep. Start with the
[documentation hub](../README.md), [booking-ledger design](booking-ledger.md),
[Xero architecture](../xero/ARCHITECTURE.md),
[payment and settlement invariants](../invariants/payment-and-settlement.md),
[money invariants](../invariants/money.md),
[locking guide](../CONCURRENCY_AND_LOCKING.md) and
[fee authorities](../AUTHORITATIVE_FEES.md).

Read the complete threads before implementing: [#3527](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3527),
[#3532](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3532),
[#3584](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3584),
[#3585](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3585),
[#3586](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/3586),
[#4219](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4219),
[#4361](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4361),
[#4450](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4450),
[#4451](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4451),
[#4453](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4453),
[#4460](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4460),
[#4461](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4461),
[#4482](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4482) and
[#4908](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4908).
