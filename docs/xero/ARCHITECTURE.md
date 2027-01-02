# Xero Subsystem Architecture

> Part of the [documentation hub](../README.md).

This document maps the operational Xero integration: the ~50 `xero-*` modules
in `src/lib`, the database tables they own, the API routes and cron tasks that
drive them, and the dataflow through the three main flows (outbound documents,
inbound reconciliation, repair/hardening). It complements the repo-wide
[`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) ("Xero integration layers"), which
lists the module boundaries; this document explains how the pieces move at
runtime.

Source of truth for behavior is always the code. This map was produced by the
2026-07 quality wave (issue #1128) and reflects the codebase at that date.

## Membership subscription invoices

`MEMBERSHIP_SUBSCRIPTION_INVOICE` is an outbound outbox discriminator anchored
on `MembershipSubscriptionCharge`. Its correlation key is charge-stable.
Dispatch resolves the snapshotted recipient and uses the account/item mapping
frozen at confirmation,
then searches by the immutable `MEMSUB-*` reference. Zero matches creates an
AUTHORISED ACCREC invoice with inclusive line amounts, at the tax treatment
resolved for the charge's own anchor (see
["Tax treatment"](#tax-treatment) below); one exact
contact/account/item/amount/due-interval/type/state match is adopted. Only `AUTHORISED` is
adoptable; draft, submitted, paid, voided, and deleted invoices conflict rather
than being emailed. Duplicates or a mismatch set
the charge to `CONFLICT` without calling an Xero update endpoint.

Creation/adoption is committed locally (charge, covered subscriptions, canonical
Xero link) before `emailInvoice`. If email fails the operation is `PARTIAL` and
the charge is `EMAIL_FAILED`. Retrying enqueues the same charge key; the stored
`xeroInvoiceId` makes dispatch skip lookup/create and retry only email with its
stable email idempotency key. Crash recovery follows that same path.

The charge is the operation's `localId` (`subscriptionInvoiceChargeId`), and the
queued payload is the queue type alone (`INV-INT-026`, #3971). It used to carry
`chargeId`, which the persisting redactor blanks as a Stripe charge key, so every
subscription invoice failed with "Membership subscription charge not found:
[REDACTED]". A FAILED row is retried from Xero Operations: Retry sends the same
row back to the outbox under the same correlation key, and the active-key index
refuses it while another attempt for the charge is live. It refuses a charge
that already has a Xero invoice (resend its email from Subscription billing) or
no longer needs one, and the worker completes a charge already invoiced and
emailed without calling Xero.

The frozen recipient name/email are audit evidence. Dispatch deliberately uses
that recipient member's current Xero contact identity and Xero contact email.
Inbound invoice changes are joined back through charge coverage so a shared
family invoice updates recipient and non-recipient subscriptions together.

## Contact and member partial-success boundary

Contact creation keeps the provider call outside the local link transaction. Once
Xero returns a contact id, `createXeroContactForMember` carries a typed server-only
phase if the local link is unconfirmed or if the link committed before operation-log
completion failed. The admin routes for create, link, unlink, and contact import
track their own authoritative commit phases and return fixed `409 XERO_PARTIAL_SUCCESS`
recovery metadata for ordinary failures as well as hosting-participant contention.
Only positive, proven facts cross the API boundary; caught provider/database detail
remains server-side. Refresh and cleanup flags are included only while that specific
step is unfinished. The partial-unlink recovery names the two pieces of state that
can outlive the nulled pointer — the member's CONTACT ledger rows may still be
ACTIVE (`contactLinkRowsMayRemainActive`) and the `XERO_UNLINK` audit entry may be
missing (`auditEntryMayBeMissing`) — each only while that step is genuinely
unfinished, so the operator knows what to check rather than only that the unlink
"completed only in part".

An exact unmarked member contact-create reservation is treated separately as
`CREATE_IN_PROGRESS`: it suppresses another Create but does not claim that Xero
created a contact. Resetting a stale `RUNNING` reservation to `FAILED` preserves
that conservative state through `ORPHANED_STALE_RUNNING`. A recorded
provider-created pending-link phase retains the stronger recovery copy even after
the same stale reset.

Three things clear these fences, and only these three. Successful completion closes
the operation through the normal funnel. Explicit admin resolution
(`/api/admin/xero/operations/[id]/resolve`) sets `manuallyResolvedAt`, which every
blocker predicate filters on. And a canonical link commit closes a
provider-created create whose OWN recorded contact is the one just linked —
`closeProviderCreatedContactRecoveryForLinkedContact`, called from the manual link,
the inbound patch, and `findOrCreateXeroContact`'s phase-2 write, inside the same
Member row fence. That last one is deliberately narrow: `FAILED` rows only (a
`RUNNING` reservation is still live provider work), proven provider creation only,
and an exact `resolvedContactId` match. A create that made a *different* contact
stays open, because Xero then holds a second contact for this member and that is a
duplicate an operator must adjudicate. The write is a status-guarded `updateMany`,
so it is idempotent and a concurrent admin resolve simply wins.

Member merge, account deletion and the member detail display all read one predicate
for this — `findMemberContactChangeMergeBlocker` — so a refused member can never
render as clean. The refusals name the blocking operation id and point at
Admin → Finance → Xero Sync → Operations; the member detail Xero panel discloses the same
operation even when the member IS linked, which is precisely the case that used to
read clean while both lifecycle operations refused them.

`findOrCreateXeroContact` with `repairExistingLink` is the one caller allowed to
reserve a CREATE for an already-linked member: the caller has declared the current
link unusable (Xero rejected the reference, or an admin forced a re-sync), and
refusing was a dead end for a walk-in placeholder-email owner whose email search is
skipped by design. Repair first re-resolves by exact name — that search excludes
archived contacts, so a live same-named contact is re-linked rather than duplicated,
while an archived or absent one leaves creation as the honest outcome.

All consuming admin surfaces treat this as recovery, not a retryable failure. They
suppress duplicate create/link/unlink/import actions, reload or reflect canonical
member state, and keep a focused alert mounted across loading and refresh failure.
Provider idempotency, queue redelivery, and the rule that provider calls stay outside
database transactions are unchanged.

## Contact email containment on a copy

`INV-CONFIG-005` (ENV-SAFETY 3, #3036; epic #2986). Every application-managed
Xero contact write consumes `INV-CONFIG-003`'s canonical environment role before
it puts an email address on a contact.

**Two layers, answering two different questions.** *Which role is this?* is
answered for every Xero write there is or will be. *Is this contact contained?* is
answered where a document could reach a member.

**Layer 1 — the role, at a chokepoint.** `callXeroApi` is the single wrapper every
provider call in this subsystem goes through, and it refuses a MUTATION while the
role is UNKNOWN, before the retry ladder and before any usage row (nothing was
attempted, so nothing is metered). The classification is fail-closed: an operation
whose name does not begin with `get` is a mutation, so a writer added later is
refused without being enumerated. Reads are deliberately allowed — see
`xero-environment-write-gate.ts`. This layer exists because the funnel below is
NOT the whole story: a census on this issue found seven writers that never touch
it, and the surfaces claiming "nothing is written to Xero" were therefore false.

**Layer 2 — the contact funnel.** `findOrCreateXeroContact` is the funnel every
Xero DOCUMENT writer goes through to obtain its contact, so the containment gate
lives INSIDE it rather than at each caller. Counted on this branch there are
**twelve** direct call sites: `xero-booking-invoices.ts`,
`xero-subscription-invoices.ts`, `xero-entrance-fee-invoices.ts`,
`xero-supplementary-invoices.ts` and `xero-group-settlement-invoices.ts` (the five
invoice creators, one each), `xero-credit-notes.ts` (**two**),
`xero-modification-credit-notes.ts`, `xero-applied-credit-allocation.ts`,
`nomination.ts`, the admin force-sync route and the operation-retry worker. Plus
one INDIRECT site: `retryXeroWriteWithContactRepair`'s default `repairContactLink`
(`xero-contacts.ts`), which re-resolves to a DIFFERENT contact when it repairs a
stale link — and which is outside every transaction, verified rather than assumed.
`createXeroContactForMember` and `updateXeroContact` ask the same question for
themselves, because neither goes through the funnel.

**And three writers that need CONTAINMENT without going through the funnel.** The
rule is not "every Xero write": it is every operation that raises a new document
against a contact, or that can leave an invoice OUTSTANDING against one — because
those are the ones Xero's own reminders can act on. Three qualify:
`createXeroMembershipCancellationCreditNote` (the fifth credit-note creator,
which takes its contact from the invoice it is crediting),
`updateXeroBookingInvoiceForBooking` (re-pricing can RAISE the amount due) and
`deallocateExcessAppliedCreditForBooking` (removing credit raises it too). All
three call `requireContainedXeroContactForInvoiceOperation`, and **each names the
contact its own operation will act on** rather than letting the helper look one
up: the first version resolved `Member.xeroContactId`, which is a DIFFERENT
contact from the invoice's after a member merge or an admin re-link — so it proved
containment of a contact the operation never touched. The cancellation credit note
passes the invoice's contact, the booking re-price passes
`currentInvoice.contact` (which is why its check sits below the invoice read
rather than at the top of the function), and the deallocation asks Xero which
contact its invoice belongs to — a read it spends only on a copy, because the
contact is supplied as a lazily-called function. Recording a payment, allocating a credit note and voiding an invoice only
reduce what is outstanding; archiving a contact and changing contact-group
membership carry no document and no address. Those take layer 1 and not layer 2.

**The restored-database path is the reason this exists.** A copy restored from the
club's live database arrives with every member already linked, so the funnel's
steady-state fast path returns the stored contact id with no provider write and no
look at what that contact holds. Every invoice is raised `AUTHORISED` and stays
that way — deliberately, so settlement behaviour remains testable on a copy — and
Xero's own invoice reminders email the contact's stored address for outstanding
authorised invoices **with no API call from this application at all**. So
`INV-CONFIG-004`'s gate on `emailInvoice` is not sufficient: containment has to
happen before the invoice exists, on the id the funnel is about to hand back.

**Which role read, and the one substitution that would break it.** Containment
consumes `resolveEnvironmentRole()` directly and NEVER `resolveDeliveryPolicy()`.
The delivery policy exempts a confirmed copy that has declared a local capture
mailbox, because a capture intercepts everything this application sends; Xero
sends from its own servers, so a capture container never sees an invoice email.
A non-production installation therefore needs full containment regardless of its
transport mode — which includes every stack the browser suite runs on.

**The three answers.**

| Role | What happens |
| --- | --- |
| `PRODUCTION` | Nothing. `applyXeroContactEmailPolicy` is the identity function, no containment record is read or written, and every payload, stored request payload and idempotency key is byte-identical to before this change. |
| `NON_PRODUCTION` | Every address written into a contact payload is replaced by its contained form, and any contact the funnel is about to return is proved contained first. |
| `UNKNOWN` | Refused. No transform (UNKNOWN is not evidence of being a copy, so rewriting the club's real accounting on a guess is as wrong as emailing real members on one), and no provider MUTATION at all — no invoice, credit note, contact, payment or credit allocation — until the role is declared. Reads still run. |

**The contained address.** `xero-sandbox-contact-email.ts` is a pure leaf: a
SHA-256 of the normalised address, on the reserved `xero-sandbox.invalid` domain
(RFC 2606, never deliverable). Deterministic, so the same real address always maps
to the same contained one and a restored copy can recognise a contact it has
already dealt with; idempotent, so nothing double-wraps when the address travels
back out of Xero and into a payload again. The domain is deliberately NOT one of
the three placeholder domains — see `INV-CONFIG-005` for why merging them would
make a copy stop behaving like production.

**The proof, and what it costs.** One `XeroSandboxContactContainment` row per Xero
contact, holding the contained address derived from the member's current stored
address plus whether a deliverable address was actually overwritten. The steady
state is one indexed read per contact and **zero** provider calls, so a batch or
subscription run over hundreds of members touches Xero not at all. A provider read
and at most one provider write happen once per contact, on first containment, with
an idempotency key derived from the contact id and the address being written. A
row is written only after reading Xero's stored value back — never from "we
believe we sent that" — and the fast path requires the recorded address to match
what the application would write today, so a change to the member's address
re-verifies rather than trusting a claim made before the change.

**And the proof expires.** The fingerprint notices a LOCAL change; nothing
notices a change on the provider side, which is the side the proof is a claim
about. So the fast path also requires the proof to be younger than
`XERO_CONTAINMENT_PROOF_MAX_AGE_MS` (24 hours) and re-reads the contact past it.
The residual is the window: a change made in Xero, or a repair pushed from the
live site, is not noticed until it expires. `rewroteAddress` is monotone for the
same family of reasons — a re-verification finds the contained address in place
and would otherwise retract the record of a real overwrite, which is what the
operator count is built on.

**Where it runs.** Outside every transaction, like every other provider call in
this subsystem: after the funnel's short advisory-locked link transaction has
committed, and before the id reaches anything that can raise a document. No caller
of the funnel is itself inside a transaction — **verified at every call site
above, not deduced.** The stronger-sounding claim, that a caller *could not* be
inside one because the funnel opens its own, is FALSE and is not made: such a
caller would simply take a second pooled connection, which was already a pool
hazard before this change (it is what F7, #1355, restructured this function
around). The group-settlement path resolves its contact before its
`pg_advisory_xact_lock(1)` fence opens, which is the hazard `INV-CONFIG-004`
recorded for the same caller.

**Failure is a refusal.** If containment cannot be established — the provider read
fails, the write fails, the proof cannot be recorded, the migration has not been
applied — `XeroContactContainmentError` propagates and the document is not raised.
A copy that could not contain a contact and invoiced anyway is the outcome this
rule exists to prevent.

**The inbound direction.** A contained address must never become a `Member.email`:
both "import this Xero contact as a member" paths refuse one, because a member
minted from it would read as reachable on every screen and be able to receive
nothing.

**The bulk contact sync IS affected, and says so.** It matches members to contacts
by address, so on a copy every contained contact stops matching. It used to report
those as "No matching member by email", which is the same false-reason defect this
change fixed in `xero-member-import.ts`: the contact HAS an address, it simply
cannot be used. It now carries its own reason, so a copy's sync report says what
actually happened rather than implying the club's data is wrong.

**Operator surface.** `/admin/environment` reports how many contacts are
contained, how many of those were holding a deliverable address this installation
overwrote, when the first containment was, when the last check was and when a
deliverable address was last actually replaced — or "unavailable" rather than a
zero when a figure cannot be read. It also LISTS the rewritten contacts (member
name, a link into Xero, the instant), because the repair is per contact and is
performed by hand in Xero: no shipped route can push a stored address onto a
contact that already holds one, a copy is forbidden from writing a real address,
and the live site holds no record of what a copy changed. No email address of any
kind reaches that payload.

## Seeding the missing person contacts (#2939)

`INV-INT-022` (the census) and `INV-INT-023` (the run). A club arriving here has
years of Xero history and a membership
list that only partly matches it. `findOrCreateXeroContact` gives a member a
Xero customer the first time a document is raised for them, which is fine month
to month and useless before a first real use: nobody knows how many members have
no customer, which of them Xero already holds one for, or which would become a
duplicate. `xero-missing-contact-seeding.ts` answers all three and then does the
work in bounded chunks, behind **Members with no Xero contact** on
`/admin/xero`. Three modules: `xero-missing-contact-seeding-shape.ts` (the types
and the call-cost constants, importing nothing so the admin panel can key its
copy on the engine's own unions), `xero-missing-contact-seeding.ts` (the census)
and `xero-missing-contact-seeding-run.ts` (the run).

**It resolves nothing itself, and that is the design.** Every contact is
obtained by calling `findOrCreateXeroContact` once per member. Five properties
therefore come with the funnel rather than being written a second time here, and
each is one a bulk tool could plausibly have got wrong:

| Property | Where it comes from |
| --- | --- |
| Link before create, against the PROVIDER | the funnel's Xero email search, which runs before any create. A missing local link is not proof Xero has no contact, so the cache is never treated as the answer |
| Retry and replay converge | the member-scoped reservation under the member row fence, plus a member-scoped Xero idempotency key. A re-run, a concurrent invoice and an interrupted chunk all land on one contact |
| The two-homes refusal | phase 2's `lockXeroContactHome` + `assertXeroContactHasNoOtherHome` (`INV-INT-018`) |
| Undeclared installations write nothing | `resolveXeroContactEmailPolicy` and the `callXeroApi` write gate (`INV-CONFIG-005`, epic #2986). The run additionally asks the gate once up front, so an operator gets one refusal rather than one per member |
| Contact-email containment on a copy | `ensureXeroContactContained` |

**The one thing it asks the funnel to do DIFFERENTLY: `requireAuthoritativeMatch`.**
The funnel's defaults are tuned for a document writer, where the expensive
outcome is a blocked invoice. Two of them proceed on an answer the provider did
not give: a Xero search that fails for anything but the daily limit falls
through to a CREATE, and a create Xero refuses on its contact-name uniqueness
rule is recovered by adopting the existing same-named contact — on the
NORMALISED NAME ALONE, with no email comparison.

Both trades invert for a bulk run. Nothing is blocked by refusing; what is
expensive is a duplicate customer in a ledger with no merge API, or worse, a new
member silently linked to a fifteen-year-old contact that happens to share their
name, after which every invoice, statement and reminder for them lands on
somebody else's account — and the panel would report it as "linked to a contact
Xero already had", indistinguishable from the safe email match the operator
approved.

So the run passes the option, which only ever turns a fallback into a refusal
and can therefore create or link nothing the default would not. A member the
provider could not be asked about authoritatively becomes a recorded failure the
next run retries. The run then compares the contact id the funnel RETURNED
against the one the reviewed plan promised, because a plan digest cannot see a
divergence that happens inside the funnel after the plan already matched.

**Why this is not the bulk path `INV-INT-019` used to exempt.** That exemption
was written before this tool existed, and its parenthetical named #2939 — which
reads as though whatever #2939 built would inherit it. It does not. The refusal
is unaffordable to a path that holds one transaction open across many contacts,
because the contact-home key would be held for the length of the run. This path
holds no such transaction: it is a loop of independent per-member calls, each
opening and closing the funnel's own short phase-2 transaction. The lock is
taken and released once per member, exactly as for a single invoice. #2939 also
closed the inbound exemption rather than leaving it standing —
`applyInboundMemberContactPatch` and the bulk member import both take the key
and the refusal now.

**The census, and why the dry run refuses before a contact sync.** The dry run
writes nothing at all and classifies from `XeroContactCache`. If that cache has
never been refreshed it returns `cacheReady: false` rather than counts, because
an empty cache makes every member look like "no contact in Xero" — the one
answer that would send an operator confidently towards duplicates. It also
reports the cache's AGE and marks it stale past a week: existence was always
checked and age was not, yet age is exactly what turns a "no cached match" row
into a duplicate, since a six-month-old cache reads identically to a
five-minute-old one.

**It classifies on BOTH axes the funnel can match on.** The email index answers
"does Xero already hold a customer at this address"; the NAME index answers
"will Xero refuse a create for this member because it already holds a customer
with this name", which is a different question and the only one of the two the
provider enforces. Both come from one pass over the cached contacts already in
memory, and the name is normalised with `normalizeXeroContactMatchValue` — the
same normaliser `findExistingXeroContactByExactName` compares with — so a name
this index finds is exactly a name the funnel's recovery would have adopted on.

**The run's bound is three guards, and each closes a door the others cannot.**
It processes the intersection of the member ids the operator reviewed with a
pushable set recomputed server-side at execution time. The reviewed half keeps
out anybody who became eligible only since the review; the recomputed half is
the revalidation of every row, so a stale or forged id is simply absent.

Membership is blind to a member whose PLAN changed while they stayed pushable —
the operator approves "link Jane to the contact Xero already has", the contact
sync archives it underneath them, and Jane is still pushable, now as a create.
So the reviewed plan's digest is posted with the ids and compared, refusing with
`SeedingPlanChangedError` exactly as the sibling member-grouping re-sync refuses
with `plan_changed`. There is still no persisted dry-run row and no single-use
claim, unlike that re-sync (#1961) — its plan is a set of Xero group ADDs a
double-run would repeat, whereas every write here is idempotent by member, so
the digest is carried in the request rather than stored.

The third guard is `requireAuthoritativeMatch` plus the returned-id comparison
above, which catch what happens INSIDE the funnel after the plan has matched.

**Bounded by real cost, and by the clock.** The chunk size is derived from what
a member actually costs: two Xero calls with contact grouping off (an email
search and a create), and up to four with it on, because the funnel's tail then
runs a managed-group sync that short-circuits before any provider call only in
`NONE` mode. A flat 25 was at least 75 calls against a 60-per-minute budget. A
wall-clock budget also stops the loop and returns its partial result, because a
route killed by its host's timeout loses the whole result — the summary audit
row is written after the run returns — while the contacts it created stay in
Xero.

**Ambiguity is returned, never guessed.** Six classes: a school already holds
the only contact on the address; another member holds it; two unlinked members
share the address (the family case, where a dependant carries the parent's
address); several contacts carry it; the one that does carries a different name;
or — on the name axis rather than the email one — Xero already holds an active
contact under this member's exact name at a different address. The name
comparison for the fifth is `namesAppearToMatchMemberAndContact`, shared with
the link-mismatch report rather than copied (`INV-SSOT`).

**What the operator is told afterwards.** Every member the chunk touched is
named, with what happened to them and WHICH Xero contact they ended up on —
counts alone cannot show a wrong adoption. A failure carries its kind, because
each has a different remedy and one of them, `PARTIAL_SUCCESS`, has standing
guidance that is *do not repeat the action*. Reviewed members the run declined
to touch are separated into those an earlier chunk already did and those that
stopped being pushable, which are different events and only the second needs
looking at.

## What an erasure leaves in Xero (#3058)

`INV-INT-024`. Engine `xero-erased-member-contact-review.ts`, shape
`xero-erased-member-contact-review-shape.ts`, surface
`GET /api/admin/xero/erased-member-contacts` and the **Erased members with a
Xero contact** panel. It is the mirror image of the missing-contact census
above: that one finds members with no contact, this one finds contacts with no
member.

**Erasure asks Xero for nothing about the CONTACT, by decision.** Both erasure
paths — the approved `DeletionRequest` anonymisation in
`deletion-requests/[id]/route.ts`, and the approved lifecycle `DELETE` in
`member-lifecycle-actions.ts` — null `Member.xeroContactId`, retire the
canonical `CONTACT` link, delete the `XeroContactCache` row, and stop. Xero
keeps the contact, its details, its history and every invoice raised against it.
There is no provider-cleanup queue, no destructive retry state and no `erasure
pending Xero` state, so no replay can create provider work.

**It is not free of Xero writes altogether, and the earlier wording said it
was.** Erasure cancels the member's future `PENDING`/`PAYMENT_PENDING`/
`CONFIRMED` bookings through `cancelBooking`, which enqueues account,
modification and refund credit notes and kicks the outbox. Those are ordinary
cancellation writes in the accounting ledger — the same ones any cancellation
makes — and they touch no contact, but a treasurer who read "nothing at all
happens in Xero" could disprove it from their own credit notes. Three things
hold the narrower claim: neither erasure source names a provider call or an
outbox enqueue; every DIRECTLY imported module that reaches Xero is declared by
name with its reason in `member-erasure-no-xero-mutation-contract.test.ts`, of
which there is exactly one (`booking-cancel`, on the anonymising path); and
`findOrCreateXeroContact` asserts the member is available for a contact change
before any provider call, so the credit-note path's own contact repair
(`retryXeroWriteWithContactRepair`) cannot mint a contact for the member the
erasure just anonymised.

That import check is one level deep on purpose. Measured on this tree, 358
modules are reachable from the anonymising erasure and **31** of them reach a
Xero provider call or an outbox enqueue — an allowlist over that is a census of
the application, not a guard. The older `/(^|\/)xero/` specifier test was worse
than depth: it read `membership-cancellation-xero` and
`organisation-xero-contacts` as not-Xero modules, so either could have been
imported onto an erasure path and passed unseen.

**Two filters turn retired links into a review.** A retired `CONTACT` link is
not evidence of an erasure: the merge-loser teardown, the admin manual unlink
route, `cleanupStaleCanonicalXeroObjectLinks` and the `INV-INT-020` school
transfer all produce one. So the engine first drops every contact that still has
a local home — asked through `findXeroContactHomes`, which is `INV-INT-018`'s one
accessor and therefore reads the `Organisation` column as well as the `Member`
one, so a school's live Xero customer is never reported as abandoned — and then
requires a POSITIVE erasure record: an approved `DeletionRequest`, or an approved
`MemberLifecycleActionRequest` with action `DELETE`. Both outlive the row they
describe. The anonymisation markers are deliberately not consulted;
`INV-LIFE-015` calls them a strong signal rather than a schema invariant, and a
hard delete leaves no row to carry them.

**What it cannot see**, stated because a review aid that reads as a guarantee is
worse than one that does not: a contact whose canonical link was never written.
Measured across the eight writers of a non-null `Member.xeroContactId`, every
one writes that link except `createXeroContactForMember`, which commits the
column in one transaction and the link in the next and documents the window;
`backfillMemberContactLink` repairs pre-ledger history.

**Disclosure.** Ids, the erasure kind and its date, to `finance:view`. The
contact cache is read for `contactId` and `contactStatus` only — its other
columns hold the erased person's name, email, phone and address — and a contact
Xero holds as `ARCHIVED` or `GDPRREQUEST` is counted rather than listed.

**How a row is retired, and why it needed a `POST`.** Nothing local can see a
treasurer archive a contact. The bulk contact sync's changed-contact fetcher,
`fetchChangedXeroContactsFromXero`, passes `includeArchived: false` and is the
only fetcher that sync uses for them on either path; the three call sites that
pass `true` are driven by ids derived from records that still hold a contact id,
and an erased member holds none. And the erasure deleted the cache row. So an
archived contact was permanently invisible here: the row stayed listed for ever,
the archived counter stayed zero, and the archived branch was dead code in
production — while four places promised the list would shrink when Contact Sync
ran.

`POST /api/admin/xero/erased-member-contacts` closes that loop. It asks
`getContacts` about exactly the ids on screen with archived included, keeps ONE
field of the answer, and stamps it on the retired `CONTACT` link's `metadata`
(`xero-erased-member-contact-status-check.ts`).

**The two verbs are gated differently, and the split is the point.** The `GET`
is `finance:view`: it computes from local state, calls no provider and writes
nothing, so any officer admitted to the treasurer audience may read what an
erasure left behind. The `POST` is `finance:edit`. It spends the club's metered
Xero allowance — fifty ids a call, with an explicit `XeroDailyLimitError`
branch — and once that allowance is gone, invoice sync, payment sync and the
outbox stop for everybody until it resets; and it writes the observation onto
the retired link. That is the same level `missing-contacts` takes on its run,
and the same one the two mismatch-resync panels take from the route map's
default for a `POST` under `/api/admin/xero`. The panel matches it with an
`AdminViewOnlySectionBanner` and a `ViewOnlyActionButton` on the check, so a
view-only officer reads the list and is not offered a button that would 403. It writes no `XeroContactCache`
row deliberately, for two independent reasons: a full refresh re-imports the
erased person's name, email, phone, address and the date of birth this
application writes into the NZBN field; and a status-only stub would give
`buildXeroContactCompanyNumberPatch` the "we looked and it is empty" reading
that is its permission to write, re-creating from the privacy screen exactly the
defect the erasure deletes the row to avoid.

The alternative — making Contact Sync fetch archived contacts — was rejected on
measurement: that loop has no archived handling at all, so archived contacts
would flow into member matching and creation unguarded.

**Retention, stated because the screen's whole subject is erasure.** A row is a
durable on-screen record that a member id was erased and when. It goes when Xero
is observed to hold its contact as archived or GDPR-erased, and otherwise it
stays indefinitely — correctly, because there really is an orphaned customer
nobody has decided about.

## Entrance-fee invoices

`ENTRANCE_FEE_INVOICE` is a one-off per-member charge (#1886, F21). Before
minting, `createXeroEntranceFeeInvoice` re-checks the invoice named on the fee's own
row (`INV-MONEY-063`), or, for a fee with none, the durable
`ENTRANCE_FEE_INVOICE` link, and then adopts by reference: it searches Xero by
the member-unique reference (`Entrance fee (<Tier>) - <full member id>`) and
adopts only THIS member's own `AUTHORISED` invoice for the expected amount.
Voided/deleted/draft invoices are ignored (so a re-issue is never suppressed), a
different-contact match is never adopted, and a wrong-amount or duplicate match
surfaces a `PROVIDER_MISMATCH`/`DUPLICATE_REFERENCE` conflict instead of a silent
adopt-first — the same discipline as the subscription path. Concurrent
double-minting is prevented by a member-scoped Xero mint idempotency key (mints
converge on one invoice, mirroring the contact path in F7/#1355) rather than a
DB lock across the provider call, backstopped by the raw partial unique index
`XeroObjectLink_entrance_fee_active_unique` (at most one ACTIVE entrance-fee link
per member).

An officer's Retry of a failed entrance-fee row (#5419) bills what the row was
queued with, never the configured fee: `entranceFeeContextForRetry` reads its
queued request, or else the invoice line the handler saved over it, trusted only
when that line's amount reproduces the row's correlation key. The retry claims
the row (`runWithClaimedOriginal`) and passes the claim, so the outcome lands on
that row. A row that records no amount, or a handler that closes it without an
invoice, answers 409 with the reason; it is never reported as a success.

## Tax treatment

Every document above — membership subscription invoices, entrance-fee
invoices, booking and group-settlement invoices, credit notes and the promo
adjustment lines — carries the tax treatment resolved by
`resolveXeroTaxRendering` in
[`xero-tax-anchors.ts`](../../src/lib/xero-tax-anchors.ts), never a literal
tax code (#4632, `INV-CONFIG-007`). This is the ONE renderer: it reads the
club's GST schedule (`loadClubTaxSchedule`,
[`club-tax-settings.ts`](../../src/lib/club-tax-settings.ts)), resolves the
period in force on the document's own anchor date, and turns it into the
`LineAmountTypes` and `taxType` string every builder uses
([`xero-tax-rendering.ts`](../../src/lib/xero-tax-rendering.ts)).

**The anchor is the charge, never the render or send date** (owner decision A,
11 Nov 2026): a booking's anchor is `Booking.createdAt`, and a group place's
is its organiser's booking's, so a joiner's journal split matches the combined
invoice its lines go on (`readBookingTaxAnchorInstant`,
[`booking-tax-anchor.ts`](../../src/lib/booking-tax-anchor.ts), read by both
sides); a subscription
charge's is its own `createdAt`, and its cancellation credit note shares that
anchor; an entrance-fee invoice's is its outbox operation's `createdAt`. A
booking made before the club's GST registration or rate changes keeps the
treatment it was made under for its whole life, so its invoice, every edit's
document and every credit note agree with each other and with the
member-money journal, which splits the same booking's charges on the same
anchor (`resolveBookingMoneyPostingContext`,
[`door-context.ts`](../../src/lib/member-money/internal/door-context.ts)).

The schedule has one writer, `saveClubTaxPeriod`/`deleteClubTaxPeriod`
([`club-tax-settings-write.ts`](../../src/lib/club-tax-settings-write.ts)),
behind `PUT`/`DELETE /api/admin/club-tax`, Full Admin only (ALP-757). A save
adds or edits one period, the baseline included; a delete removes a later one.
Each is judged by the dates whose treatment (registration, rate, Xero code) it
changes: none, as when a period's GST return frequency or accounting basis is
recorded, is allowed anywhere; a change covering today or later starts
tomorrow at the earliest; a change starting earlier must end by today and is
refused while any booking (by its anchor), subscription charge, subscription,
or entrance-fee or account-credit grant outbox operation was made in its dates. So no document already rendered, and no
charge already made, changes treatment. With the Xero module on, a period whose
treatment changes is refused outright when Xero's own tax-rate list does not
carry the chosen code active, at the chosen rate, usable on revenue; the
schedule and Xero's own codes can never disagree. With it off, Xero is not
read and a registered period keeps its code, or takes the previous registered
period's. The page `/admin/finance/gst` shows the history; before a change to
today's treatment saves, it counts the bookings still in progress on the chosen
date that will keep the old treatment (bookings, not documents — each
booking's documents all follow its one anchor). Its guide:
[GST](../guides/gst.md).

**Tax categories** (#5209, `INV-CONFIG-008`). A line that is not sales income
names its category instead of a code: `xeroCategoryLineTax` in the same
renderer, resolved for an anchor by `resolveXeroCategoryLineTax`
([`xero-tax-category-mappings.ts`](../../src/lib/xero-tax-category-mappings.ts)).
Sales tax on income is the schedule's own code; Sales tax on expenses, Exempt
and Zero rated are `XeroTaxCategoryMapping` rows stamped with the Xero tenant
they were chosen in. An unregistered period renders no tax type in any
category. A registered line whose category is unmapped, from another tenant,
or mapped to a rate Xero no longer has active throws
`XeroTaxCategoryUnavailableError` before any provider write, so its operation
waits rather than sending a guessed code. The first such line is #4988's spent
opening credit coded to the mapped Opening Credits account (`INV-PAY-162`): the
applied-credit allocation asks `resolveXeroCategoryLineTax` for it before its
first provider write, and the outbox returns the row to PENDING under
`TAX_CATEGORY_AWAITING_MAPPING`, spaced five minutes apart
([`xero-tax-category-hold.ts`](../../src/lib/xero-tax-category-hold.ts)). Inside
a card booking's invoice operation the same error fails that operation, as any
allocation failure there does, and an officer retries it. The settings screens
refuse what would strand the line
([`xero-opening-credits-exempt-guards.ts`](../../src/lib/xero-opening-credits-exempt-guards.ts)):
Opening Credits on an account another role uses, Opening Credits mapped before
Exempt while a registered period applies or is scheduled, and Exempt cleared
while Opening Credits is mapped. The clear is refused while Xero is
disconnected too: only a row the connected tenant does not own is known to be
unused, and disconnecting deletes the connection row. A registration scheduled
while Opening Credits is mapped and Exempt is unusable is allowed (owner
decision, 22 Nov 2026, on #4988): `readXeroTaxHealth` warns of that state, and
the hold keeps each spent opening credit waiting. The account-mapping save
checks and writes in one transaction under the configuration import's key
(#5391,
[`xero-account-mapping-save.ts`](../../src/lib/xero-account-mapping-save.ts)),
so two saves, or a save beside a config import, can no longer store a shared
Opening Credits account; `readXeroTaxHealth` still reports one stored before
that, by running the save's own rule, `openingCreditsAccountConflicts`, over
the stored rows. The one writer,
[`xero-tax-category-write.ts`](../../src/lib/xero-tax-category-write.ts)
(Full Admin, `PUT`/`DELETE /api/admin/xero/tax-categories`), reads Xero's rates
fresh before a Serializable single-table transaction with its audit row and no
advisory lock; `readXeroTaxHealth` reports a mapping that stops passing.

**A refund line on an expense account** (#5235). A club may map
`hutFeeRefunds` to a revenue account or to an expense account
(`INV-INT-021`). The account is the only thing that choice changes: every line
that reads the mapping (the refund and edit credit notes, the card-refund
reversal invoice, a supplementary invoice's negative line, an organiser-extra
adjustment) still takes its tax type from the club's treatment through
`xeroLineTax`, never from the account's own default, so a refund to a member
carries the sales tax the original invoice line carried. Xero decides per tax
rate which kinds of account the rate may sit on. The tax codes a refund note
can still carry are those of every registered period in force from the
earliest anchor of a refundable booking (stay not ended, or payment still
holding money) and from today on (`readRefundableTaxTypes`,
`xero-refund-expense-tax.ts`). The mapping save refuses an expense refunds
account Xero says one of them cannot sit on (409 on that row; 503 when the
rates cannot be read), and `readXeroTaxHealth` warns when the stored mapping
reaches that state another way, judged against the chart last stored, even
after its hour is up. The card-refund reversal copies the item and account
codes of the payment's latest live card refund note
(`hutFeeRefundLineCodedAs`), falling back to today's mapping only when no card
note can be read.
`xero-refund-method-documents.test.ts` pins the line for both kinds of account.

**A goodwill line on an expense account** (#5563, #5917; `INV-CONFIG-010`).
`goodwillWriteOffs` accepts an income or an expense account (owner, 20 Dec
2026). `codeMintLine` codes the line for both senders: a grant's own note,
anchored on its operation (`xero-admin-grant-credit-note.ts`), and a legacy
grant's share of a booking's remainder note, anchored on the booking
(`xero-applied-credit-allocation.ts`). Both read the goodwill mapping loudly
(`MINT_LINE_CATEGORY_KEYS`: a failed read of it, or of the Hut Fee Refunds
mapping it falls back to, fails the send rather than guessing an account under
the income code), then call one helper,
`resolveMintLines` (`xero-mint-line-resolution.ts`), before their first
provider write and outside any transaction. When the note carries tax and the
goodwill line names an account, that account is classed by the decision chart
(`readFreshChartOfAccounts`, `xero-chart-of-accounts-fresh.ts`: the stored
chart while fresh, else one fetch from Xero, the same chart the mapping save
refuses by). A code it does not list with a class is refused: the operation
ends FAILED and an officer retries it from the Xero Operations list; it never
falls back to income. On `EXPENSE` the line is in the Sales tax on expenses
category, resolved by `resolveXeroCategoryLineTax` like the Exempt line, and
never merged with an income line. At the send,
`assertMintLinesSentToJudgedOrganisation` refuses a category code, or a chart,
judged in another organisation than the one sent to. That holds whether
goodwill's own mapping or its `hutFeeRefunds` fallback (`INV-INT-021`)
supplied the account; an item-coded line, and any line of an untaxed note, is
coded as before. A category Xero cannot carry is a wait the outbox holds: the
grant note's handler rethrows it with its row RUNNING, as the allocation's
does. On a card booking the legacy share mints inside the invoice operation,
which fails instead and needs an officer's Retry.

The settings rules are `xero-goodwill-expense-guards.ts`, the Exempt rules'
counterpart, all judged on the account the line names once a write lands
(`goodwillLineAccount`, through the pure `resolveAccountMappingFromRows`):
while a registered period is in force or scheduled, the mapping save refuses
an expense account without a usable Sales tax on expenses rate, or one the
chart cannot class (`goodwillMappingSaveRefusal`, which reads no chart for a
club never to be registered; re-checked under the save's lock by
`goodwillLineAccountDrifted`). A failed database read of the stored chart
throws; only a failed ask of Xero reads as unavailable. Clearing that category
is refused while the line needs it (`salesTaxOnExpensesClearRefusal`); the
configuration import warns, judging the rows as the apply writes them, item
codes included (`goodwillImportWarning`). `readXeroTaxHealth` warns when the
line cannot be coded (`goodwillLineHealthProblems`), judging the account
against the chart last stored. The clear and the warning share one reach, the
periods a goodwill note can still carry tax from (`readGoodwillNoteTaxTypes`:
today and later, refundable bookings, and unsent `goodwillWriteOffs` grant
operations, filtered by the payload's `mappingKey`).
`goodwill-write-off-account.test.ts`, `xero-admin-grant-credit-note.test.ts`,
`xero-tax-health.test.ts`, `xero-tax-category-write.test.ts`,
`config-transfer-xero-goodwill-expense.test.ts` and the account-mappings
`route.test.ts` pin it.

### The journal's GST on each line (#5208)

**The member-money journal's GST is the figure of record** for a booking's
primary invoice (owner decision, 18 Nov 2026, Option A). The journal splits a
booking's whole stay charge once; Xero, left to itself, rounds each line, and
the two can differ by up to half a cent a line. So a new primary invoice for a
GST-registered club sends each line's `TaxAmount`: the stay component's live
tax shared across the stay lines, and the change-fee components' tax across
the fee line, by `allocateTaxAcrossLines`
([`member-money/internal/tax.ts`](../../src/lib/member-money/internal/tax.ts)):
each line's exact share floored, the cents left over to the largest
remainders, earliest line first on a tie. Line order is guest order
(`createdAt`, then `id`: `BOOKING_GUESTS_IN_DOCUMENT_ORDER`). Example at 15%:
lines of 80.00, 80.00 and 40.00 carry 10.44, 10.43 and 5.22, which is the
journal's 26.09;
Xero's own lines would sum to 26.08. The planner
(`planPrimaryBookingInvoice`) adds the amounts only to a COVERED plan; an
unregistered club, a conflict, a replay and a paused send carry none, and are
byte-for-byte what they were before. Since #5473 a supplementary invoice and
an edit's credit note carry the journal's GST the same way (below); combined
group settlement invoices still carry Xero's own per-line tax.

Xero documents the override. Its Accounting API Invoices page
(<https://developer.xero.com/documentation/api/accounting/invoices>,
LineItems, `TaxAmount`, read 22 Nov 2026) says: "The tax amount is auto
calculated as a percentage of the line amount (see below) based on the tax
rate. This value can be overriden if the calculated TaxAmount is not
correct." Xero's OpenAPI spec as shipped in `xero-node`
(`dist/gen/model/accounting/lineItem.d.ts`) says the same: "This value can be
overriden if the calculated <TaxAmount> is not correct".

**The live safeguard.** The app does not take that on trust. After every
create of a primary invoice, supplementary invoice or edit credit note, and
every update of a primary invoice,
[`xero-tax-override-safeguard.ts`](../../src/lib/xero-tax-override-safeguard.ts)
compares the tax Xero returns with the tax sent, line by line, on lines whose
request carried a `TaxAmount`. A difference records one
`XeroTaxOverrideMismatch` row per sync operation, naming the document's kind
(`documentRole`; `providerInvoiceId` holds a note's id for a note, and a row
with no role is a primary invoice), with an audit row
(`XERO_TAX_OVERRIDES_PAUSED`), and **pauses** the overrides: while any row is
uncleared, all three kinds go without line tax and Xero works the GST out
itself. The sync operation's own outcome never changes, and the export
manifest records the invoice as a `TAX_CENTS` conflict. The pause shows on the
Finance dashboard (`xero-tax-overrides-paused`), in the Xero health check and
on the "GST overrides" card on `/admin/finance/xero`, where a finance editor
checks the listed invoices in Xero, ticks, writes a note and resumes
(`POST /api/admin/xero/tax-override-pause/clear`, audit
`XERO_TAX_OVERRIDE_PAUSE_CLEARED`). The app never switches to another option
on its own (owner decision, 20 Nov 2026). A 400 from Xero on a sent
`TaxAmount` fails the operation visibly, like any other refusal.

How the pause meets queued and in-flight work:

- The pause is read, outside any transaction, when each outbox run builds its
  lines. An operation queued before the pause and sent during it carries no
  `TaxAmount`, and its manifest freezes `taxAllocation: "PAUSED"`.
- A run already past its pause read still sends with overrides, and is checked
  like any other.
- Invoices already sent keep their amounts. An update copies Xero's stored
  amounts, so it never adds or strips an override; it is still checked.
- A retry under the same idempotency key is compared only on lines that
  attempt sent a `TaxAmount` for. Xero answers a replay with the ORIGINAL
  invoice, so a reply is not compared at all when any earlier attempt under
  the key sent other line tax (sent while paused, or by the release before)
  or when it bills other line amounts; the manifest still records the
  difference as a `TAX_CENTS` or `STAY_CENTS` conflict. That is the primary
  invoice's rule; a supplementary invoice and an edit credit note read an
  earlier attempt's outcome as well (Replays, below).
- The check runs as soon as Xero answers. A run that dies before it is not
  checked again: the replay path records the manifest from the stored request
  and does not ask Xero for the invoice.
- Clearing claims only the rows listed and still open, so an invoice flagged
  after the card loaded keeps the pause on. Nothing is re-sent; overrides
  resume on the next run.

**Supplementary invoices and edit credit notes (#5473).** Each is planned
against the journal before it is sent (`planSupplementaryBookingInvoice`,
`planModificationCreditNote`), with the pause read outside any transaction
and the earlier attempts under its key (the lines each stored and how it
ended) read before this attempt stores its request. A COVERED plan with overrides on carries the tax its slices moved
in the journal: the stay slices' summed tax across the stay lines and the fee
component's across the fee line (`taxLinesFromJournal`). An edit's lines can
net added and removed nights (+51.00 and −50.00 for a 1.00 slice), so the
figure is not shared in proportion, which would multiply its rounding by line
over net: each line takes its own GST at the rate the journal's tax code
records (`clubTaxRateOfCode`), and only the residual moves, a cent at most a
line, to the lines that rounded furthest the other way
(`allocateTaxByLineSplit`). A residual larger than one cent a line is a
`TAX_CENTS` conflict and the builders' lines go. A note's slices are
reductions, so their tax is negated. The primary invoice keeps its #5208
allocation, in proportion. Paused, unregistered or in conflict, the lines are the builders' own.
After the create, the safeguard compares Xero's reply as for a primary
invoice, and the recorder re-plans under the mode the send used and holds the
result to the lines sent and returned (`confirmBilledSliceDocument`): a
re-plan that now gives other tax (the journal moved in between) or a reply
holding other tax is a `TAX_CENTS` conflict. Example at 15%: a 200.00 booking
invoiced at 26.09, edited up 40.00 (5.21; each line's own GST at the rate
adds up to 5.22) and down 90.00 (11.73 across its lines; their own adds up to
11.75) leaves 19.57 in Xero, the journal's tax on 150.00
(`xero-slice-document-journal-tax.realdb.test.ts`).

- **Replays.** Xero answers a repeated key with the document
  the first request raised, so a reply holding other line tax than this
  attempt sent may be an earlier attempt's document. Each earlier attempt
  under the key is read with how it ended (`readEarlierXeroAttempts`):
  `RAISED` (its operation holds the document's id, or its stored response
  names one), `REFUSED` (its stored response proves Xero refused it and
  created nothing: xero-node's rejection with a 4xx status other than 408,
  which covers a validation refusal and a minute 429, or the stored day-limit
  error; read the same where the outbox stored the rejection's text inside
  an Error, as it does for a queued operation;
  `responseProvesXeroRefusedCreate`), or `UNKNOWN` (anything else: no
  response yet, a timeout or reset, a 408, a 5xx; read as "may be in Xero",
  as the outbox reads its own rows, `INV-INT-041`). An earlier attempt counts
  when it billed the same total, sent other line tax, was not `REFUSED`, and
  the reply holds its lines: the same cents on each, and the tax it sent
  wherever it sent any (`earlierAttemptsExplainingReply`, the one test the
  safeguard and the manifest share). Then no mismatch is recorded and the
  overrides are not paused. So a lost reply's replay, or a second attempt
  overlapping one still in flight, does not pause the club; a refused first
  attempt followed by a resend whose GST Xero changes is compared and does,
  and so is a reply holding neither attempt's tax (5.20 lost, 5.21 resent,
  5.22 returned: Xero changed one or the other).
  The manifest (`confirmBilledSliceDocument`) is planned from an earlier
  attempt's stored lines, never re-allocated, and frozen
  `taxAllocation: "EARLIER_ATTEMPT"` when that attempt is known to be the
  document: it is `RAISED`, it sent line tax and Xero holds exactly that tax,
  or the reply bills its lines and not the lines sent. When the only
  explanation is an `UNKNOWN` attempt that sent no line tax (a paused send
  whose reply was lost, then a resend at 5.21 that Xero answers with 5.22),
  the document may equally be this attempt's with its GST changed, so the
  manifest is a `TAX_CENTS` conflict holding the lines sent and no coverage,
  as `confirmBilledPrimaryInvoice` records a primary invoice's, with a
  warning in the log; the club is not paused. The document is never recorded
  as plainly covered. No admin screen lists manifest conflicts yet, for any
  document. A mismatch row was not used for it, because an open row is what
  pauses, on this release and on the one before it. With no earlier attempt that counts the
  difference is a mismatch row, the pause, and a `TAX_CENTS` conflict.
  Restating a queued invoice's amount keeps the old request's stored lines
  (they mark a document that may be in Xero); they bill another total, so
  they never count.
- **Voids.** Neither role has a coverage release, and both keys are fixed by
  the edit and its amount, so no app path re-raises a voided supplementary
  invoice or edit note: a resend under the key gets the voided document back,
  its tax and manifest untouched.
- **Not taxed:** a note scoped to a give-back or billed offset
  (`OTHER_SCOPE`), a note that nets a settled share against what the edit
  returns (`REDUCTION_NETTED`), a booking-anchored clearing note, refund and
  account-credit notes, and combined group settlement invoices all keep
  Xero's own tax.
- **Limits.** A slice's tax is the journal's tax after the edit less its tax
  before, so a line can carry a cent more or a cent less than its own GST at
  the rate, never further, and a 1-cent slice can carry a cent of tax; Xero may
  refuse it (the operation fails visibly) or change it (the pause). Proved
  only on the stand-in, not on live Xero: that Xero keeps a `TaxAmount` sent
  on a credit note line and on a supplementary invoice line, what it does with
  a line whose `TaxAmount` is a cent from its rate, how Xero itself rounds a
  line's GST (the stand-in rounds half up, as the app's own figure does),
  whether it keeps an idempotency key for a request that created nothing, and
  whether a validation refusal echoes the document under an all-zero id.
  An operation stores only its last try's reply, so a refusal that follows a
  try Xero left unanswered in the same call (a 5xx or a timeout, then a 429)
  carries a mark from `withXeroRetry` and reads as unknown, not refused. One
  limit of the stored history remains: an outbox row is reused across
  attempts, so only its last attempt is read, and only the newest 20
  operations under a key are read. Either can pause the overrides on a
  document Xero did not change; finance checks it and resumes. So can two
  attempts in flight at once when the later one, sent while paused, reaches
  Xero first: the earlier one read the history before the later stored its
  request. If the read
  itself fails, a slice document's reply is compared as a first send, and a
  primary invoice's is not compared (#5208's rule).
  Documents sent before the release, or while paused, keep Xero's own GST;
  nothing already sent is touched or re-sent.

Stripe fees and payouts (#4520, Ledger M8 PR 2) are posted to the member-money
journal from Stripe's balance evidence, but nothing sends them to Xero yet: the
interim poster (#4997) or M13 will, coded by `stripeFees`, `stripeFeeInputGst`
(only when the club posts the GST on Stripe's fee separately), `stripeBankAccount`
and a bank account key not yet registered
([`member-money-ledger.md`](../design/member-money-ledger.md), section 10).

## Bird's-eye dataflow

```mermaid
flowchart LR
    subgraph Triggers
        BIZ[Booking / payment / refund /\nmembership flows]
        WH[Xero webhook\n/api/webhooks/xero]
        CRON[Cron\n/api/cron/xero?task=...]
        ADMIN[Admin UI\n/api/admin/xero/*]
        CLI[scripts/xero-booking-repair.ts]
    end

    subgraph Ledger [Reconciliation ledger &#40;Postgres&#41;]
        OPS[(XeroSyncOperation)]
        LINKS[(XeroObjectLink)]
        EVENTS[(XeroInboundEvent)]
        CURSORS[(XeroSyncCursor)]
        CACHES[(XeroContactCache /\nGroupCache / AdminCache)]
    end

    subgraph Workers
        OUTBOX[xero-operation-outbox\nprocessQueuedXeroOutboxOperations]
        RETRIES[xero-operation-queue\nprocessQueuedXeroOperationRetries]
        INBOUND[xero-inbound-reconciliation\nrunXeroInboundReconciliationCycle]
        REPAIR[xero-booking-repair\nrunBookingXeroRepair]
        HARDEN[xero-hardening\nbackfill / cleanup / report]
    end

    subgraph Infra [Infrastructure]
        CLIENT[xero-api-client\ncallXeroApi + withXeroRetry]
        TOKENS[xero-token-store\nencrypted tokens + refresh lease]
        OAUTH[xero-oauth\nconsent / callback / disconnect]
    end

    XERO[(Xero API)]

    BIZ -- enqueue + kick --> OPS
    WH -- store event --> EVENTS
    WH -- bounded kick --> INBOUND
    CRON --> OUTBOX & RETRIES & INBOUND & HARDEN
    ADMIN --> OPS & EVENTS & REPAIR
    CLI --> REPAIR

    OUTBOX -- claim PENDING --> OPS
    RETRIES -- claim REQUEUE --> OPS
    INBOUND -- claim RECEIVED/FAILED --> EVENTS
    INBOUND -- cursors --> CURSORS
    REPAIR -- plan/apply --> OPS

    OUTBOX & INBOUND & REPAIR & HARDEN --> CLIENT
    CLIENT --> TOKENS
    OAUTH --> TOKENS
    CLIENT <--> XERO
    XERO -- webhooks --> WH

    OUTBOX & INBOUND --> LINKS
    INBOUND --> CACHES
```

Two design rules shape everything below:

- **Every Xero side effect is a ledger row.** All outbound writes and inbound
  reconciliations run inside a `XeroSyncOperation` (started/completed/failed
  via `xero-sync.ts`), and every created/discovered Xero object is linked to a
  local record through `XeroObjectLink`. The admin diagnostics, health
  snapshots, repair tooling, and hardening reports are all queries over this
  ledger.
- **Provider calls stay out of business transactions.** Business flows never
  call Xero inline. They enqueue an outbox operation inside their own
  transaction and then *kick* the worker after commit
  (`kickQueuedXeroOutboxOperationsIfConnected`, ~20 call sites). Cron sweeps
  whatever the kicks missed.
  One deliberate exception is contact-group membership
  (`syncManagedXeroContactGroupForMember`): it runs after the business change
  has committed, calls Xero directly through `callXeroApi` (retries and rate
  limits included), ledgers one `XeroSyncOperation` per member, and is repaired
  by the dry run and bulk re-sync rather than an outbox retry. Both grouping
  axes, membership type and age and subscription category, share it
  (`INV-INT-050`, `INV-INT-051`).

## Module map

Every caller imports the focused module that owns the behaviour. The
`src/lib/xero.ts` compatibility facade (re-exports only) was retired in #4930:
it hid the subsystem's real dependency graph and closed one of the money-core
import loops. `src/lib/__tests__/module-graph-census.test.ts` fails any import
of it, of any kind, and any static import cycle (`INV-SSOT-008`); it replaced
the `eslint.config.mjs` override #1208 added for the `xero-*` modules alone.
The facade's `import "server-only"` marker moved to `xero-api-client`, the one
module every provider call goes through (`INV-OPS-013`). Shared JSON-guard micro-helpers (`asRecord`/`readString`/
`readNumber`) live in `xero-json`. The subsystem groups as:

### Infrastructure

| Module | Owns |
| --- | --- |
| `xero-config` | Resolves the operational connection **from the encrypted DB store** (#2079): client id/secret and webhook key via `IntegrationCredential`, and the redirect URI from `NEXTAUTH_URL` (the wrapped token-encryption key it used to generate was retired by #3806). No `XERO_*` credential env vars are read; legacy vars are detected and flagged. |
| `xero-bank-transactions` | The one wrapper for Spend Money, Receive Money and bank transfers, and their exact-reference lookups (#4997); also the bank-transaction reader, by reference or by id, which the member's-own-money receipt reads through. The cash-credit refresh's reconciliation check (`xero-cash-credits`) still reads one itself. See "Spend Money, Receive Money and bank transfers" under Flow 1. |
| `xero-where` | `xeroWhereEquals`: the one rule for a value matched exactly in a Xero `where` clause (a document's `Reference`, a credit note's `CreditNoteNumber`); refuses rather than escapes, trims or repairs a value that could break out of the quoted literal or be stored differently (#4997). Every exact-value lookup builds its clause here; `xero-where-census.test.ts` fails on one written by hand under `src/lib`. |
| `xero-granted-scopes` | `readXeroScopeGrant`: which accounting scopes the stored connection was granted, read from the access token's `scope` claim (#4997). A connection made before a scope joined `xero-config`'s request keeps its old grant until it is reconnected; the Operational Xero setup step names what is missing. An unreadable grant is "unknown", never "granted". |
| `xero-oauth` | Consent URL, OAuth callback (`handleXeroCallback`), client construction, disconnect (revoke + clear tokens). |
| `xero-oauth-state` | CSRF state cookie for the OAuth round-trip. |
| `xero-token-store` | Token persistence: the only copy in the encrypted credential store (`xero-oauth` / `token-set`, #3454); the `XeroConnection` row and its **refresh lease** (`claimXeroTokenRefreshLease`) so concurrent instances don't double-refresh; losers wait for the lease deadline and re-read. |
| `xero-connection` | `readXeroConnection`: the one reader of the connection's non-secret facts — tenant and token expiry — for every surface that asks "is Xero connected" (#3806). |
| `xero-api-client` | `getAuthenticatedXeroClient` (refreshes under lease), `callXeroApi` (meters every call into `XeroApiUsageDaily`/`XeroApiUsageEvent`, observes the daily budget and process-local rate-limit cool-downs), `withXeroRetry` (in-process retry for 429/5xx/408), `XeroDailyLimitError`, `XeroTransientOutageError`. |
| `xero-api-usage` | Daily budget constant and usage recording/summary. |
| `xero-active-operation-statuses` | The active correlation-key population, shared by enqueue, resolution and repair reads. The census pins it to the partial unique index; supplementary-invoice statuses alias it and wider blockers extend it. |
| `xero-api-errors`, `xero-error-shape` | Error classification helpers (status code, body message, headers). |
| `xero-error-alert` | Ops email on sync errors, limited to one an hour across every error type by an `AlertCooldown` claim (#5407). |
| `xero-links`, `xero-record-links`, `xero-record-types` | Deep links into the Xero UI and into local admin pages; shared record-activity types. See "Deep links into Xero" below for why the tenant GUID cannot be used in a Xero URL. |
| `xero-link-short-code` | `getXeroOrgShortCode()` — the organisation short code for links built on the SERVER (the twin of the `useXeroOrgShortCode` hook). Never throws; null means "build the generic link". |
| `xero-feature-flags` | `XERO_ENABLE_DAILY_MEMBERSHIP_REFRESH`, `XERO_ENABLE_LIVE_MEMBER_GROUP_LOOKUPS`, `XERO_ENABLE_AUTOLOAD_XERO_CONTACT_GROUPS`. |
| `xero-organisation` | Cached connected-org facts: financial-year-end month, org name, lock dates, the deep-link **short code**, and the **base currency** (#3633, read off the same `getOrganisations` response, so no extra call). |
| `xero-base-currency` | `xeroBaseCurrencyMismatch()` — the one comparison behind the warning shown when the organisation's base currency differs from the club's currency (#3633). Invoices carry no currency, so Xero books them in its base currency. A warning only: it changes no invoice. `xero-base-currency-server.ts` hands the base currency to a server page only for a viewer who may read the organisation summary (finance view). |

### Reconciliation ledger core

| Module | Owns |
| --- | --- |
| `xero-sync` | The ledger primitives: `startXeroSyncOperation` / `completeXeroSyncOperation` / `failXeroSyncOperation`, payload redaction + hashing, `buildXeroIdempotencyKey`, `upsertXeroObjectLink` (enforces single-active canonical links for Member CONTACT, Payment PRIMARY_INVOICE, MemberSubscription SUBSCRIPTION_INVOICE; a `mergeMetadata` write lays its record over the stored metadata in one statement, `xero-object-link-metadata-merge.ts`, so two writers of one link both keep their keys, #4445), `recordXeroInboundEvent`. |
| `xero-sync-cursors` | `XeroSyncCursor` read/write for incremental syncs, plus throttling helpers. |
| `xero-stale-operations` | Filters/counters for operations stuck in RUNNING and inbound events stuck in PROCESSING (feeds cron health, the admin reset/replay actions and the automatic inbound takeover). |

### Outbound document pipeline

| Module | Owns |
| --- | --- |
| `xero-operation-outbox` | `enqueueXero*Operation` (every queue type in `XERO_OUTBOX_QUEUE_TYPES`) and the worker `processQueuedXeroOutboxOperations` (scans the indexed `queueType` column via `XERO_OUTBOX_QUEUE_TYPES`); also WAITING_PAYMENT release/reap for supplementary invoices. |
| `xero-supplementary-invoice-enqueue` | Queueing a booking change's supplementary invoice (`enqueueXeroSupplementaryInvoiceOperation`, the edit-review and organiser-extra in-transaction enqueues) and the per-anchor advisory lock `lockSupplementaryInvoiceAnchor` (#3170). Moved out of the outbox unchanged by #4930 so the worker and its booking-invoice handlers no longer import each other. |
| `xero-operation-outbox-payload` | The queue-type constants (17 since #3635, plus the `XERO_OUTBOX_QUEUE_TYPES` list the pending scan filters on), payload schemas, and payload→expected-operation mapping used to claim rows safely. |
| `xero-operation-retry` | `retryXeroSyncOperation`: immediate replay of a failed operation (admin "Retry"), including contact-payload rebuild for member contact ops. |
| `xero-operation-queue` | Background replay: a REQUEUE `XeroSyncOperation` wraps the original id; `processQueuedXeroOperationRetries` claims and executes them via `retryXeroSyncOperation`. |
| `xero-operation-claim` | The shared `claimXeroSyncOperationToRunning(id, guard)` single-flight (#1272 part 2): one conditional `updateMany` that flips a PENDING row to RUNNING (with the four error/timestamp resets) only when `count === 1`. Both the outbox scan and the retry scan delegate their claim to it; only the caller's guard predicate differs. |
| `xero-booking-invoice-queue` | Thin helper: enqueue booking invoice + immediate kick, for callers that want one line. |
| `xero-booking-edit-settlement` | Classifies an admin booking edit into the right financial follow-up (update invoice / supplementary invoice / credit note) and queues it. |
| Kept late captures (#3635, `INV-PAY-110`) | A card payment captured after its booking was cancelled and KEPT by a treasurer (the #3639 task dismissed), recorded exactly as a card receipt: GROSS, dated the club day of the Stripe charge (`stripe-capture-date.ts`, stored on the row before the send; a kept change payment's supplementary invoice likewise), paid from `stripeBankAccount` that day. One pure decision, `decideLateCapture` (`late-capture-kept-xero-rules.ts`), serves the reaper, the late-capture release, the dismissal, the worker and the repair tool. A change payment on an invoiced booking is recorded by the document its change's evidence names (#4324, `INV-PAY-144`; `keptChangeCaptureRoute`, decided once by the keep - and the repair tool - in `planKeptLateCaptureXeroRecord`, under the approval task's row and then the change's supplementary-invoice anchor lock): its change's supplementary invoice where one naming the capture is paid or awaiting release, including a reaper-retired row re-queued inside the keep, with the capture's receipt queued on that same transaction where the row goes out unpaid, or stamped `STALE_WAITING_PAYMENT_CAPTURED` there where the capture does not cover it, the officer emailed only after commit (#5220); a waiting one goes through the late-success release after commit, followed by a receipt only for a live unpaid change-invoice target under the anchor; its own `ADDITIONAL_CAPTURE_RECEIPT` - a payment on the invoice that bills the change, capped at Xero's AmountDue, with no gap check on a cancelled booking - where the change settled against the primary (#3980's marker), never had a supplementary invoice, has a live one billing this capture (raised unpaid, or recording it - never one moved onto, and paid by, another capture, or waiting on another intent), or is the anchor of a live #3980 gap invoice; the `KEPT_LATE_CAPTURE_INVOICE` where every supplementary invoice of the change was withdrawn or records another capture and no live gap invoice bills it; and nothing, for the repair tool to name, where no change can be read from the capture, even where an unpaid invoice names it (the owner's decision on #4324) - except a released-credit capture whose booking invoice the cancel cleared, which is no change payment and gets the `KEPT_LATE_CAPTURE_INVOICE` (#4380). A paid cancel leaves the primary standing, so a separate kept invoice for a change it bills would count the income twice. Whatever another writer records of the capture (`readCaptureRecorder`: the primary's create, a gap invoice's payment, the credit-release sweep's share, #4253) is taken out of a kept invoice, and a capture another writer records or holds whole gets none; the repair tool's dry run lists that net figure. Once a kept invoice bills a change, the supplementary enqueue raises no invoice for that change and the repair tool offers none; a #3980 gap invoice so refused raises the treasurer's `PRIMARY_INVOICE_UNDERBILLED` task instead, naming the change (`keptInvoiceBillsChange`), since the gap would bill that change a second time. The receipt counts as the capture's receipt for its refunds (`readLateCaptureXeroReceipt`, through the one read of its payment link), its worker re-reads the task under the anchor before Xero where its unlocked read finds the capture no longer kept, and always before storing a decision, closing its row in that same transaction when the capture is no longer kept, and credits back refunds once recorded; an approval after a reopen takes the anchor before its first write and withdraws one that has decided nothing. The booking's own payment, and a change payment on a booking Xero never invoiced, get a `KEPT_LATE_CAPTURE_INVOICE` (`xero-kept-late-capture-invoice.ts`) anchored on the approval task (`ManualRefundTask`) and keyed by it, carrying `capturedCents` and `capturedOn`, its payment through `createXeroPaymentForInvoice`. It touches neither the booking's own invoice nor its clearing note. A new queue type rather than a third supplementary anchor, because that builder is a booking change's document and its task anchor already means a second ask. **Refunds** of every kind are the ordinary refund note, owed only once the app recorded the capture's receipt (`readLateCaptureXeroReceipt`, `late-capture-xero-receipt.ts`: none, recorded, or resolved by hand; #4380: where the capture has no record of its own, the credit-release sweep's payment on the booking invoice is recorded for the cents its links record, and for the paid-another-way verdict only where they record the whole capture), so an invoice cleared at cancel never causes a Stripe-account refund. Notes are sized per capture (`noteLateCaptureRefunds`, the capture's refunds less the notes recording its `paymentIntentId`; complete for every late-capture refund made since #4131, which refunds only the capture's own charge, `lateCaptureOwnChargeSlice`; the stated limit is a slice the previous release's plan took from another charge, before the deploy or by an attempt redelivered across it, which is not the capture's and stays the nightly self-heal's case, raised against the booking's own invoice), name the capture's own receipt and never `payment.xeroInvoiceId`, and are dated the refund's day; the worker credits back refunds taken before its send (`creditBackLateCaptureRefunds`). Every refund-note cap and gap reads one figure, the note-eligible cash (`refund-note-eligible-cash.ts`): the cash evidence less refunds of late captures without an app-recorded receipt, so the nightly self-heal never raises one. A receipt capped at its invoice's room (`INV-PAY-139`) holds only part of the capture, so the verdict carries `recordedCents` - the gross capture less what its stored plan put on no invoice, every planned leg counted; (#4380) that plan and a kept-capture invoice's figure are net of the credit-release sweep's share, which counts only as far as the sweep's active links record it, from before the cut-over too (`sweepShareLeftOutOf`, reading the share as the sweep does; a link with no figure counts for none); the sweep's own payment, those linked cents; the gross for every other recorder - and every sizing caps a capture's refunds there through one helper, `lateCaptureNotableRefundCents` (#4383): the eligible cash, and so the execution-time cap, the note's ask and its bank-transfer split, the unnoted-refund reader, and (#5343) a card refund's own note on a bank transfer, when it is queued and again when it is sent (`readCardRefundNoteRoom`), less the capture's other notes. That per-refund cap is a safeguard, unreachable today: a card refund's own note exists only on an Internet Banking payment, and a receipt records less than gross only from a stored plan whose one writer stands down off a card payment (`not-a-card-booking`); it holds if a later change lets a capped receipt reach an Internet Banking payment. Stated limit: the capture's other notes are every non-CANCELLED row, as asks are counted, so a sibling note that never lands (FAILED, refused, voided later) keeps holding its room until it is cancelled and the next note call runs; that under-notes for a while and never notes past the receipt. The refunds above it get no note; `LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND` names them apart (`aboveRecordedCents`, never in the by-hand figure), to record by hand only if an officer recorded the capture's unrecorded part by hand, as the receipt's unchanged alert asks. A late capture is known by its task row, so one whose automatic refund went out while its record did not (a crash, or a lost record write the webhook answers 500) is recorded first - by Stripe's redelivery, or by the self-heal's own check before it raises any card note, each proving from the refund's Stripe metadata that the late-capture door sent it (#4149, `late-capture-record-recovery.ts`); a payment the self-heal cannot check that night gets no card note. Meanwhile a `charge.refunded` for it queues no generic note, and on a cancelled booking a capture that landed after the cancel (the handler's marker or a cancel claim, `late-capture-landed-after.ts`) is outside the note-eligible cash even before its row exists, and the self-heal finds such captures from its own list rather than the gap (#4170); a capture the superseded-payment refund refunded on a cancelled booking is one of these by its cancel claim, so it is never noted, and the self-heal never asks Stripe about it (#4173). **The task row is the lock**: the enqueue (dismissal, repair) and the worker's send-time check take it `FOR UPDATE`, the check and a withdrawal commit together, and a raised invoice's missing payment is retried whatever the task's status (the repair tool offers it). Approval: an unsent row is withdrawn, a PARTIAL one goes back for its payment. Retry sends FAILED/PARTIAL back to the outbox from the kept queued payload. **An approved refund that Stripe gave up on, closed as "Paid another way"** (#3924 round 6, `INV-PAY-122`) leaves the capture in the Stripe account, so it owes the same receipt (`decideLateCapture`'s `refundClosedPaidAnotherWay`): the close queues it (putting a FAILED row back to PENDING only if it cannot have reached Xero - no payment link, no attempted invoice call, `keptReceiptMayHaveReachedXero`, #3924 rounds 7 and 8; one that may have is left FAILED and the close reports it held for an officer, never queued, as its dialog promised from the same fact, `keptReceiptHeldForOfficer`, round 9), and the worker writes the receipt's link under the task row, then queues the close's bank-transfer refund note at most once in a second transaction under the same row, so the note never precedes the receipt and a note failure never rolls the link back. Since #4381 (`INV-PAY-144`) a change payment on an invoiced booking is recorded by the keep's split instead (`paidAnotherWayReceiptDocument`, from the keep's own reading, `readKeptCaptureRecord`, under the task row and then the change's anchor): its own `ADDITIONAL_CAPTURE_RECEIPT` on the invoice that bills the change, whose worker queues the close's note; the kept-capture invoice only for what no other writer records; and, where another writer records all of it, nothing more (owner decision, 28 Nov 2026 on #4381): the close's bank-transfer note is queued with the close against the one invoice in Xero that records the whole capture, never for more than it records (`readLateCaptureRecordedElsewhere`, read by the paid-another-way verdict only: the booking's primary invoice where it recorded the capture when linked, or a gap or the change's own paid invoice covering the change without naming the payment); the credit-release sweep's hold keeps the waiting key with nothing queued until the sweep records the capture, when the verdict names the sweep's invoice and the note follows (#4380), and its dialog and the repair tool (`PAID_ANOTHER_WAY_REFUND_NOTE_AWAITS_CREDIT_RELEASE`, report-only) say the note follows and never to record it by hand, since that note would credit it twice; and any other case - parts on two documents, an invoice not yet in Xero, a figure that cannot be read - or no readable change answers `none`, so the dialog tells the treasurer to record the refund by hand. The repair tool names every other close with no note raised or queued (`PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND`, report-only). The repair tool runs the same split for a receipt never queued (`queueMissingPaidAnotherWayReceipt`). A receipt already on its way as a change's supplementary invoice (queued, sending or FAILED) gives the close the same waiting key with nothing queued, and that invoice's worker runs the same note step once it is sent (`queueWaitingPaidAnotherWayNote`, round 8). A FAILED one is told apart (`invoiceFailed`), and an officer's retry sends it back through the outbox on its own row with its queued payload, so the receipt reads its invoice and the note step runs - never an inline replay on a new row that names no capture (round 9). Round 10: only a change invoice whose capture an approval task owns goes back this way (an ordinary card edit's keeps the inline replay); one whose change already carries an active `SUPPLEMENTARY_INVOICE` link is refused with a 409 telling the officer to mark it resolved (`late-capture-change-invoice-retry.ts`, reading the link with the receipt reader's own `findActiveSupplementaryInvoiceLink`, round 11) - and, round 12, not to record by hand the close's share, whose note follows the linked invoice, but to record by hand the capture's card refunds no note answers (`readUnnotedLateCaptureCardRefunds`: its own `PaymentRefund` rows less the notes naming it that reached Xero, round 13; round 14: the row is resolved first, a note sent with no reply - the executed payload, no id, `refundCreditNoteCreateAttempted` - is named apart for the officer to check Xero before recording it, here and in every record-by-hand finding, and while the card verdict still names an invoice in Xero the figure is the note writer's own; round 15: a note is also in Xero by its active `REFUND_CREDIT_NOTE` link naming the capture, so an officer's retry on a new row with no queue type counts once, a row Xero refused with a 4xx (`xeroRefusedOperation`) is never sent, and while the card notes can still land - an invoice in Xero, or a receipt row on its way - nothing is recorded by hand and the 409 says the app notes the gap the next time it notes the charge), since every card-refund path reads the resolved row as resolved by hand; with no close or a $0 one, any card refund; and one that attempted `createInvoices` (`xeroCreateCallAttempted`, `invoiceMayBeInXero`) is held for an officer to check Xero first, as a held receipt row is. For a refund closed as paid another way only (`readPaidAnotherWayLateCaptureXeroReceipt`, round 11: the close's plan, its note step and the repair finding), the receipt reader takes the change's active link, or a row resolved by hand after the app sent it, as the receipt recorded against that invoice; every card-refund path keeps `readLateCaptureXeroReceipt`, where a resolved row is resolved by hand. Both run one body. The note names the receipt by its invoice id (`creditsInvoiceId`), never by `paymentIntentId`, which would count it as the capture's card note; it takes the stepped path whatever the payment's source, sized by the close's record less its own notes (`readPaidAnotherWayCloseShare`, never the payment-wide gap, and never closed against another note's link); and the refund-note gap reports the close cash its own notes do not cover (`paidAnotherWayUncoveredCents`, by the gap's own coverage), which the nightly self-heal and the repair tool take off their card ask; for a payment with such cash the self-heal also runs the note step again (`queueWaitingPaidAnotherWayNotesForPayment`, round 9), which queues a note never queued but never retries a failed one: that is **Retry in background** in Xero Operations. The note's Xero idempotency key is the close and its own coverage, never the payment-wide watermark (round 9). The repair tool retries or queues a missing receipt (`PAID_ANOTHER_WAY_LATE_CAPTURE_WITHOUT_XERO_RECEIPT`; a row that may have reached Xero is left for an officer) and queues a note that never followed its receipt (`PAID_ANOTHER_WAY_REFUND_NOTE_NOT_QUEUED`); every approved capture's close is answered by the close's finding first, never by the kept invoice's `KEPT_LATE_CAPTURE_REFUND_RECORD_BY_HAND` (round 11); a receipt resolved by hand before the app sent it is reported, naming the capture's own card refunds less the notes in Xero naming it plus what the close paid back (rounds 12 and 13; never `PaymentTransaction.refundedAmountCents`, which can carry another hand-back), to record by hand (`PAID_ANOTHER_WAY_REFUND_NOTE_RECORD_BY_HAND`, round 9), and not once any note row of the close exists, one resolved by hand included (round 10). Wherever every card-refund path reads the receipt resolved by hand (round 13: on that verdict alone, so also a change invoice resolved before the app sent it and a close whose note row exists) and no record-by-hand finding names the capture, `LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND` names its card refunds no note in Xero answers (`readLateCaptureCardRefundsByHand`, round 12), with or without a close; `KEPT_LATE_CAPTURE_REFUND_RECORD_BY_HAND` reads the same verdict and figure (round 13), so each capture is named once, and none where the app raises the card note: the card-refund verdict is deliberately not widened to raise the note, since rows resolved before #3924 may already be recorded by hand. Every record-by-hand finding is report-only: recording a refund by hand in Xero writes no row the app reads, and the tool cannot acknowledge a finding, so it keeps appearing, and says so. |
| Change fee on a late primary invoice (#3502) | A supplementary invoice needs a primary one to supplement, so a change fee the card collected before the booking's primary invoice was raised (a credit-paid or card-plus-credit booking edited while its invoice operation was still pending or failed) is billed on no supplementary invoice. The primary invoice bills every fee recorded on the payment (`recordedChangeFeeCents`) on the one shared fee line (`changeFeeLineItem`), as [The change fee on a booking's primary invoice](#the-change-fee-on-a-bookings-primary-invoice-3750-inv-pay-119) describes, so its total equals the cash recorded plus the applied credit allocated against it and the fee is billed exactly once. |
| Reduction against an unpaid ask (#3954, `INV-PAY-120`) | An increase's supplementary invoice waits `WAITING_PAYMENT` on its card ask and is never raised before the payment. The reduction reads what the parked invoices it retires would have billed, then CANCELS them in its own transaction (`ADDITIONAL_ASK_RETIRED_BY_REDUCTION`, never revived by a late capture, which is refunded). Which invoice billed the rest of the retired ask is read from evidence, not from which invoices happen to be parked yet (`unpaidAskBillingEvidence`): a request's own money by the asking edit's own answer to whether the primary invoice existed - the minting recovery's frozen `hadIssuedXeroInvoice`, or the one the door stamped on the request row (`PaymentTransaction.hadIssuedXeroInvoice`) - and money a request carried by the re-issue or fold its history names; a re-issue its own reduction was unsure of stays unsure. The offset comes off supplementary money first (`splitUnpaidAskOffsetForXero`). Decision A (owner, 9 Oct 2026): a smaller re-issued ask gets its own supplementary invoice, anchored on the reducing edit, for that money less the offset (never more than the ask), queued once the ask is minted and not retired since (withdrawn or failed; a paid one is still invoiced), waiting on its intent so it is marked paid on capture (`queueReissuedAskSupplementaryInvoice`); one held back by another invoice for the same change is recorded for an officer (ALP-1125, `recordReissuedAskInvoiceNotQueued`). Where a later increase folded that re-issue into its own ask, the invoice waits on the increase's intent instead (`queueFoldedReissuedAskInvoices`), from its door's mint or its recovery's replay. The rest of the offset the primary invoice billed (owner decision 10 Oct 2026, "Auto credit note") takes an invoice-correction credit note for exactly that part (`unpaidAskBilledOffsetCents`), queued in the edit's own transaction (`queueReductionAskFollowUps`) and allocated against the primary invoice. It is scoped `UNPAID_ASK_BILLED_OFFSET_NOTE_SCOPE` on the per-share key slot, as #3809's give-back note is, so one reducing edit has one note however often it is replayed; it moved no cash, so the inbound sync leaves it out of the refunded total; and it is raised after the edit's own note - waiting while that note is queued or running, and while the edit expects one not yet queued, for up to six hours, looked at again every five minutes rather than on every outbox run, after which the repair pass hands it to a person (`unpaid-ask-billed-offset-order.ts`); a note the repair pass queues waits exactly when the edit expected an own note, as the edit recorded it on its history row with the same rule (#4049, `unpaidAskBilledOffsetOwnNoteExpected`): an edit that settled by giving back applied credit with nothing captured, or whose note an organiser's card refund raises, expected none, so the note does not wait. A history row written before #4049 has no answer; the repair pass carries one from an earlier operation of the note, else waits whenever a reduction note is due, which can hold the note six hours and hand it to a person but never raise it first. Where the evidence cannot be established (an answer never recorded, a carried figure that does not add up), nothing is credit-noted or invoiced on a guess: the offset the primary invoice may have billed (`unpaidAskBilledOffsetUnsureCents`) and what the re-issue's invoice may still owe (`reissuedAskInvoiceUnsureCents`) are recorded, and the repair pass lists them for a person. The reduction's own credit note covers only what it returned of money paid. The edit's history names every increase whose ask it retired - by a parked invoice's anchor, a waiting recovery, or the edit stamped on the retired request row (`PaymentTransaction.bookingModificationId`), so an ask retired before its increase queued its invoice is named too; the repair pass raises nothing for a named increase and checks the reduction instead (its re-issue invoice present, deferred while its recovery is open, folded into a later increase, or carried by a later reduction), and verifies or queues the billed-offset note (`scopedBilledOffsetNote`). |
| A change's card capture nothing else records (#3953, `INV-PAY-139`) | A change made while the booking's primary invoice did not exist queues no supplementary invoice, because the primary is built later from the post-change price and bills the extra. A card capture of that change's ask that the primary's own payment did not record gets its own receipt: one `ADDITIONAL_CAPTURE_RECEIPT` outbox row per capture (entity `PAYMENT`, anchored on its `PaymentTransaction`, keyed `payment-intent:<pi>:additional-capture-receipt:v1`), found or created by `enqueueAdditionalCaptureReceiptOperation` (`additional-capture-receipt-enqueue.ts`) under the per-anchor supplementary-invoice lock on the change the capture pays for (else the booking). It is queued by the late-success release when it answers `none-queued` (outcome `receipt-queued`, counted in `released` so the webhook, the confirm route and a keep kick the outbox; a replay answers `already-released`), and by the primary's link save, before its gap check, for every captured change the invoice's recorded cash does not cover (`queueReceiptsForUnrecordedCaptures`) - so a capture that landed between the create's read and its link is covered too. On a live booking, a capture the club has not kept gets no row there, and the gap invoice never pays itself from it (ALP-1257). Never on one paid by internet banking, nor on a cancelled booking save a late capture a treasurer kept, which only the keep's decision queues (#4324, `INV-PAY-144`; a replayed release there finds its row and answers `already-released`). **One recorder per cent** (review round 1, `additional-capture-recorder.ts`): the primary's create stores the captures its recorded cash covers, oldest first, and the one it reached part of (`paymentIntentIdsRecordedAtLink`, `partiallyRecordedCaptureAtLink`, from the snapshot's `capturesAtBuild`), so a replay whose invoice Xero recorded at an earlier figure covers fewer; the #3980 gap invoice pays itself only from cash no receipt row claims, no supplementary invoice records, and that is not the credit-release sweep's share (#4494, `INV-ADDPAY-046`) (round 3: one naming the capture, or the change's own invoice that records a payment; `readSupplementaryRecordedIntents`), measured from what the link stored the primary recorded rather than re-walked from its cash, and names the captures it took, with the cents, on its queued payload (`primaryInvoiceGap`, `coveredPaymentIntentIds`, `coveredCaptureCents`; `attributeGapCash`), which the supplementary handler keeps when it sends; and `readCaptureRecorder` - asked by the enqueue under the lock, by the worker before it plans, and by the repair tool - stands the receipt down where the primary, a supplementary invoice naming the capture that records a payment (round 5: one raised unpaid naming it - the repair tool's invoice for a priced edit - is the receipt's `CHANGE_INVOICE` target instead), a gap invoice covering all of it, or the change's own invoice that records a payment records it - save (ALP-1328, ALP-1370) where those paying invoices bill less than a capture that carried the first invoice's or the gap's money: the receipt then records the rest, on the primary for at most what was carried and then the gap invoice, both out of one share (`share-withheld`, an officer told, where the primary has money due but none can be shown to be its), and its plan names them (`payingOperationIds`) so that an officer's Retry of one still records its own payment. Where the gap took only part of the capture, or the primary's payment reached part of it, the receipt records the rest (`alreadyRecordedCents`). The worker (`additional-capture-xero-receipt.ts`) plans one receipt per booking at a time through a planning gate (round 4): under the per-anchor supplementary-invoice lock on the booking it waits for a live receipt already stamped `ADDITIONAL_CAPTURE_RECEIPT_PLANNING`, or stamps its own row and goes on, so whichever takes the lock second waits whatever order the claims committed in - and none while the booking's invoice create runs; only LIVE running rows count (`liveRunningXeroOperationFilter`), so a dead one blocks nothing. A wait returns the row to `PENDING` with code `ADDITIONAL_CAPTURE_RECEIPT_WAITING`, and the outbox scan leaves it out for a minute (`outboxScanSpacesWaitingReceipts`) so it does not take the head of every kick. It records **at capture time against the invoice that bills the capture**, read from Xero: the gap invoice where the capture's change is one it bills for, otherwise the change's own supplementary invoice where it was raised unpaid (target `CHANGE_INVOICE`, round 3: it bills the change and records no payment, so the capture is its money) - waiting while either is `PENDING`, `RUNNING` or `WAITING_PAYMENT` - otherwise the primary, whose room is its AmountDue less the applied credit its card settle still allocates (`primaryInvoiceStripeCashCents`). One recorder per dollar (#4434): the capture less what another writer took is recorded across the invoices that bill it — unpaid invoices naming it, oldest first, then the gap invoice for the change, the change's own unpaid invoice, the primary, and last (ALP-1328, `INV-PAY-191`) the gap invoice of other changes, for no more than the capture carried of earlier unpaid requests (all of one that names no change) less what other changes' own invoices still bill (`additional-capture-gap-share.ts`) — each payment capped at that invoice's room, through `createXeroPaymentForInvoice` with reference `Stripe <pi>`, Xero key `payment-intent:<pi>:additional-capture-payment:<invoice>:v1`, dated the Stripe charge's club day, linked `ADDITIONAL_CAPTURE_PAYMENT` on the `PaymentTransaction` with the invoice in its metadata; cash left over is told to an officer. **Never twice:** the decision is stored in a short transaction under the per-anchor supplementary-invoice lock on the capture's change (round 6), after reading who records the capture again under it, and a supplementary invoice queued for the change under that same lock is raised unpaid where a capture of it has a receipt that is linked, running or carrying a decision (`anchorCaptureHasReceipt`), so the two never both record it (round 7: a capture whose ledger row carries no change stamp takes the change an officer's review charge names in its reason, `captureChangeId`; one no change can be read from stores under the booking's lock, refuses where a paid invoice on the booking names no capture, and a paying supplementary enqueue on that booking naming no capture takes the booking's lock before its anchor's and counts every such capture (round 9: an invoice naming its capture records that one alone, so it is never made unpaid by them); such a capture also refuses where a change of the booking has its invoice's Stripe payment linked in Xero and no live queued row naming a capture or marking a gap invoice explains it (an invoice from before #3641) - `docs/CONCURRENCY_AND_LOCKING.md`; round 8: a reaper-retired invoice the late-success release revives for the capture is revived unpaid, under the same lock, where the capture's receipt records it); a linked payment returns at once when every planned leg is linked (one leg, or a row that has not planned, still returns on any link); each leg's earlier payment is found by its reference and that leg's amount, with no active `CREDIT_RELEASE_PAYMENT` link on its id, and only linked (#4435, reused by #4434); the decision is stored on the row before Xero is called, and a retry sends it unchanged - first linking its own live payment if Xero already shows the same reference and receipt amount with no active `CREDIT_RELEASE_PAYMENT` link on its id (round 5, #4435) - and, where another invoice would now record the capture too, switching that invoice to raise unpaid if it has not sent (round 6, `switchUnsentRecorderUnpaid`; round 9: only the change's own invoice or one naming the capture, never a #3980 gap invoice, a FAILED one only where neither its row nor its response names a Xero invoice, and the officer is asked to check Xero either way) or telling an officer to check if it has; an officer's Retry of a change's invoice asks again under the change's lock whether it may still record the payment (`supplementaryReplayMayRecordPayment`; round 11: where a capture's receipt records it - its payment linked or its decision stored, never a bare running receipt (round 12) - the row is set unpaid there, so the receipt records against that invoice, and the Retry says it was raised unpaid; the late card charge's change-invoice requeue asks the same and keeps the stored payload) - and otherwise refusing with an officer alert where another document now records it before sending a new payment (round 4), and re-checking a primary decision's room net of applied credit - or refuses; it never picks another invoice. With no room on the primary and no gap invoice it runs #3980's own check (`recheckPrimaryInvoiceWorthGap`), which raises a missing gap, never a second, and never from this capture's cash (its receipt row claims it), and the receipt waits for that invoice. **Refuses** (`FAILED`, code `ADDITIONAL_CAPTURE_RECEIPT_REFUSED`, an `ADDITIONAL_CAPTURE_NOT_RECORDED` admin alert) where Xero does not return the invoice, it has nothing left due, the gap invoice for its change is not in Xero, the invoice's own Stripe payment is still owed (its create, or the gap invoice, PARTIAL with a payment fault and not resolved in Xero), or a retry finds the room gone (record by hand, then resolve); a capture no longer kept, or on a booking since cancelled or paid by internet banking, closes `CANCELLED`. Retry sends a FAILED row back to the outbox on its own row, its stored decision kept. A Stripe refund of the capture names the receipt's invoice on its refund note (`creditsInvoiceId`, from its payment link or its stored decision, `additional-capture-receipt-link.ts`); a note queued before the receipt reached a gap invoice is flagged to an officer when it completes. Every payment-wide note still names the primary. The repair tool reports `ADDITIONAL_CAPTURE_NOT_RECORDED_IN_XERO` ("card payment not recorded in Xero") for a change capture nothing records, and a dry-run finding when a receipt planned several legs and linked fewer, and queues the receipt (`QUEUE_ADDITIONAL_CAPTURE_RECEIPT`) - automatically only where the primary's figures say which captures its cash covered; a refused receipt is handed to an officer, a failed one retried; and its missing-supplementary-invoice action raises that invoice unpaid where the change's capture's receipt has recorded it or may be recording it (its payment linked, the row RUNNING, or a decision stored on it), never for one that has decided nothing, which then records against that unpaid invoice. A treasurer-kept change capture on a cancelled booking is recorded by this receipt where the primary bills its change, and a kept-capture invoice counts as that capture's recorder here (`readCaptureRecorder`, `anchorCaptureHasReceipt`); the repair tool names those the keep missed, `KEPT_LATE_CAPTURE_NOT_RECORDED_IN_XERO` (#4324, `INV-PAY-144`). |
| Supplementary-invoice anchors | One booking change gets ONE supplementary invoice, anchored on its `BookingModification` — that anchor is what the enqueue's link-check and queued-check are scoped to, and what makes "one invoice per change" true rather than asserted. Since #3193 there is a second anchor: a `ManualRefundTask`, for the SECOND ASK — a settled financial-review share's own small invoice, raised when the change's invoice had already been sent and could not be raised to include it, or when an officer marked an earlier attempt at it (ALP-1225). It bills that share alone, never a total, and being on its own anchor is what keeps it out of every read scoped to the change. Same queue type, same handler, same advisory key namespace. **Only a SENT invoice, or one an officer marked, buys one** (#3193 fix round, ALP-1225): a row the outbox has merely claimed can return to the queue un-attempted and be raised to the combined total by the next settlement, which would then bill a separately-invoiced share twice - so the enqueue answers `short-sent` and `short-in-flight` separately and only the first, or `officer-marked` where the sums match exactly, raises anything. And because that anchor hides a second ask from the change's reads, it also hid it from the operator: `ManualRefundTask` is now a Xero local model, so the row opens on a record page, can be filtered for in the operations panel, and has a retry branch that replays it from its queued payload. **A retry bills what was queued** (ALP-1119, `INV-PAY-183`): an officer's Retry runs on a new row that holds only the Xero body, so a second Retry reads the amounts, captures and `recordPayment` back from the queued row sharing its anchor and correlation key (`xero-supplementary-invoice-retry-source.ts`, the one reader of the create replay, the second ask, a late capture's released change invoice and the PARTIAL repair), and refuses with a reason where that could bill part of the money or bill it twice. **One invoice on its way at a time** (ALP-1125, same invariant): the enqueue, the retry and every send ask one reader for the attempts and links of each change billed, so a retry's row, which has no `queueType`, and a combined invoice on another change both count. **An invoice Xero may already have is never repeated blind** (ALP-1154): Xero forgets an idempotency key 6 minutes after its first call, so a send it never answered may go again under its own key for 5 minutes. A share that settles in those minutes repeats that stored invoice once, unchanged and under its old key, and is billed on its own only where the answer matches the stored amount, payment and change (ALP-1179, `xero-supplementary-invoice-share-repeat`). Otherwise, until an officer has looked, nothing else is queued, raised or sent for that change at any age: the enqueue answers `short-in-flight` with the way out, the restate leaves the row alone, and Retry and the send gate refuse. |
| A superseded change's waiting invoice (#3403, `INV-PAY-140`) | A card change's supplementary invoice waits `WAITING_PAYMENT` on its own ask. When a later request supersedes that ask unpaid and carries its balance (`INV-PAY-098`), the invoice is re-pointed at the request that absorbed it - the first later row still payable or captured that no superseded-intent operation names (`supersededAskCarriers`) - by `followSupersededAskInvoicesToCarrier` (`superseded-ask-invoice-carry.ts`; owner decision 26 Oct 2026, "follow the money"), so that request's capture releases both invoices, each for its own amount, and a request never paid invoices nothing. It runs from the supersede's cancel step (worker and webhook; a superseded request captured late is refunded and carried on, so its refund hand-off runs it too), from every superseding minter before it returns its secret (a declined ask is carried at once, though its cancel, since #4422, may not finish then), from an edit's Xero leg that parks on an already-failed ask, from the booking repair when it queues that same waiting invoice, and from the waiting-invoice reaper before it would retire the invoice. Per change under the per-anchor supplementary-invoice lock on the change and on the carrier (booking first, else sorted), guarded on status, intent and correlation key; refused, the row left as it was, where the booking ended, the change is linked or has another outstanding invoice, or the carrier would bill more than it asks (what bills changes other than its own at most its `carriedAskCents`). A carrier already captured is released at once, unpaid where its own receipt already records the capture or is still queued to (a paid invoice moved onto it would otherwise read as the whole capture's recorder and stand that receipt down). The late-success release checks a capture against every invoice naming it together, never one at a time. The payload keeps the first intent (`parkedFromPaymentIntentId`), which a reduction reads to attribute the invoice to the superseded row's own money, and which a kept capture of that first intent no cancel row owns (a declined ask superseded before #4422 and paid from a stale tab) uses to take the invoice back before its release (`returnMovedInvoicesToCapturedIntent`), deciding again whether it records a payment for that capture. A change's invoice naming another capture never records this one, so where the carrier was paid first the stale-tab capture gets its own receipt; where the carrier is kept after the invoice went back, the change was paid twice and the carrier's release tells an officer once (`alertTakenBackInvoicesPaidAgain`). Never folded onto the later invoice: that double-bills wherever the earlier invoice issued (bank transfer queues each unpaid when priced, so nothing moves there). |

### Financial document builders (called only by the outbox worker and repair)

| Module | Owns |
| --- | --- |
| `xero-booking-invoices` | Primary booking invoice create/update (`buildInvoiceLineItems`). |
| `xero-invoice-payments` | Recording Stripe payments against invoices and Stripe refunds as credit-note payments. |
| `capture-receipt-senders` | Ledger M13 (#4525): after a capture sender stores a Xero payment id, that payment's cents are recorded on the export manifest as a `CAPTURE_RECEIPT` (`recordCaptureReceiptManifest`); the payment is sent exactly as before. This module names the capture, key and cents for the primary invoice's Stripe payment and a PARTIAL invoice repair; the other capture senders call the recorder themselves. See [member-money-ledger.md section 7](../design/member-money-ledger.md#7-outbound-rendering-and-optional-xero). |
| `xero-credit-notes` | Refund credit notes, unapplied (account-credit) credit notes, allocation to invoices. Stripe refunds settle **per delta** (#1162): a payment refunded in several steps gets one credit note per uncovered delta, keyed on a cumulative refunded-cents watermark; non-Stripe refunds keep one note per payment, except that a later cancellation hand-back on a bank transfer gets its own note keyed and sized on its task (#4287, `INV-ADDPAY-043`), and so does each card refund on one, keyed and sized on its `PaymentRefund` row (#4312, `INV-ADDPAY-047`), and each refund request (appeal) paid back by bank transfer gets its own note when its task is marked paid back, for the amount paid back, keyed by the request (`payment:<id>:refund-request-credit-note:<request>:v1`) and linked under its own role `REFUND_REQUEST_CREDIT_NOTE` (#3827, owner decision D-3813-8, `INV-PAY-118`). That role is selected by none of the one-note machinery (the link normaliser's single-note rule in `xero-sync.ts`, `cleanupStaleCanonicalXeroObjectLinks`, the drift report), never takes `Payment.xeroRefundCreditNoteId`, and is left out of `findCanonicalPaymentRefundCreditNote`'s fallbacks, so a cancellation's note and a request's never absorb each other. The booking repair tool and the failed-operations panel leave a request's note out of everything that answers for the payment's one refund note (`isRefundRequestNoteOperation`), and the request's note is queued in the same transaction as the completion that records its refund. A cash refund note's settling payment is recorded only where the money verifiably moved (`resolveRefundSettlement`, `INV-PAY-101`): Stripe for a card refund, the configured bank-transfer refund account for a recorded bank transfer, and otherwise the note is left unsettled with `refundPaymentSkipped` on the operation. The note is recorded (payment field, covering link, the row's `xeroObjectId`) in one transaction the moment Xero returns it, so an attempt that dies before its payment leaves a FAILED row naming its note; the retry and repair legs and the repair tool finish it through one read-back-then-settle (`xero-refund-note-settlement.ts`, `INV-PAY-111`): the payment or the skip, PARTIAL if the payment fails, one note-keyed payment key, dated the note's own day, and never a second payment on a note Xero already shows paid, part-paid or allocated. Rows written before #3548 with neither are listed by the reconciliation report and the repair tool (`xero-refund-note-unsettled.ts`) and settled only by an operator. |
| `xero-refund-method` | Leaf, pure: how the money went back — `card`, `internet-banking`, `account-credit` — as the ONE home for the wording every refund or credit document carries (#3529, `INV-PAY-101`), the default a method-less legacy row falls to (Stripe → card, anything else → bank transfer), and which mapping key settles a cash refund. The method is threaded from the settlement decision through the outbox payload; the builders never infer it from `Payment.source` when the caller said. Two booking-edit wordings (#3536) — *Invoice correction — nothing refunded* (an unpaid pay-on-account invoice lowered) and *Refunded in cash* (an edit-review refund paid back by hand, when the resolving officer says it went in cash; never inferred, `INV-PAY-116`) — ride beside the method as `noteWording`, which retries and the repair tool carry forward; words only, no settlement changes. Since #3935 the cash wording also reaches a since-cancelled booking's review refund note (`readRefundNoteWording`: cash only beside the internet-banking method). |
| `xero-supplementary-invoice-attempts` | The one reader of every attempt at a booking change's supplementary invoice and of the Xero links on it (ALP-1125, `INV-PAY-183`): which rows are on their way, which are being sent, and which may be in Xero without an answer - `replayable` for `XERO_KEY_REPLAY_MINUTES` after Xero first heard the send's key, `unknown` after it or where no send time is stored (`unansweredSend`, ALP-1154), whatever status the row has since - with the `createSending` and `supplementaryRetry` records it reads that from. `supplementaryRetry` also says whether the Retry repeats an unanswered send, for the two Xero panels only (`extraInvoiceFailureOf`): no decision reads it. The stamp names the key its send went under and when Xero first heard it; a key only ever refused starts no wait. |
| `xero-supplementary-invoice-refusals` | Every sentence that refuses a Retry of an extra invoice, stops its send or keeps one from being queued beside an unanswered send, in one place, so a test can put each through `explainXeroFailure`. The stopped row carries `SUPPLEMENTARY_INVOICE_STOPPED` and is shown its whole message (ALP-1125). |
| `reissued-ask-invoice-shortfall` | The officer's audit record, once per change, of a re-issued ask, or (ALP-1154) an ask a booking change added that a folding increase or a recovered card request invoices, whose own invoice was held back by another one for the same change (ALP-1125): the repair pass reads any create on the change as its invoice, so nothing else lists that money. |
| `xero-supplementary-invoice-retry-claim` | An officer's retry claiming its own RUNNING row, or putting a late capture's released invoice back in the queue, in one short transaction under the enqueue's keys, before any Xero lookup (ALP-1125). |
| `xero-supplementary-invoice-share-repeat` | A share settling just after an extra invoice went unanswered: while Xero still knows the key, asks once more for that same stored invoice, and lets the share be billed beside it only where what came back matches what was stored: change, key, body, total, payment, contact, and a status of authorised or paid. The repeat's row names the waiting share, for the officer who finds it stuck (`XeroWaitingShareNotice`) (ALP-1179, `INV-PAY-183`). |
| `xero-supplementary-invoice-mark` | An officer's mark (non-replayable, or resolved) on a failed extra invoice, written under the keys a Retry claims its row under and rolled back where one started beside it, or ran since the route read the row (ALP-1179). |
| `xero-supplementary-invoice-officer-marks` | What an officer's mark leaves the app free to bill on a change: the marked attempt, and what was marked and billed together where that is certain. The enqueue asks it, and an officer's Retry of a change's own invoice, as it is planned and just before it sends (ALP-1258). Also the keys a mark or a Retry takes, a share's own change included (ALP-1225, `INV-PAY-183`). |
| `xero-supplementary-invoice-restate` | Raising a queued extra invoice in place to a change's larger settled total, never beside a mark. Moved out of the enqueue, which holds the key (ALP-1225). |
| `xero-resolve-mark` | The resolve route's mark on any row that asks for no number, and a booking's that needs no invoice: a part-finished extra invoice's under those keys (`xero-supplementary-invoice-mark`), any other's written first and withdrawn where a Retry is found running beside it. |
| `xero-supplementary-invoice-send-gate` | The last question before every supplementary invoice create, asked under the changes' keys: is this claim still live, and is no other invoice for the same money in Xero or on its way (ALP-1125), and does no officer's mark stand on it (ALP-1179) or, for a Retry, on another amount for the same change (ALP-1258). It also puts every try of the call through two checks: Xero still remembers the key (ALP-1154), and the run still owns its row (ALP-1179). It includes the organiser-extra waiver check (#4299). |
| `xero-request-time-limit` | A time limit on one Xero request, kept on the wire (ALP-1154): a request made inside `withXeroRequestTimeLimit` is aborted at the limit and its socket closed, and reads as unanswered. `withXeroRetry` puts every try of every accounting call under one of 60 seconds (`XERO_REQUEST_TIME_LIMIT_MS`, ALP-1198). The supplementary invoice create asks for 30, and the combined invoice's email for what is left of its deadline. A write ended so fails its operation under `XERO_WRITE_UNANSWERED`, and so does one whose connection dropped or that Xero answered with a 5xx on any try: the error is marked here, or carried across tries by `withXeroRetry` (ALP-1270). A refusal, a connection that never opened (refused, timed out as it opened, or its name not found) and a read are not marked. A write left so with no status starts the same two-minute pause as a 5xx, so one run holds one document, not the whole queue. The sign-in layer has its own limit (`XERO_HTTP_TIMEOUT_MS`). |
| `xero-unanswered-write` | What a create Xero never answered holds back (ALP-1198, `INV-INT-058`): which operations count (either of `ENDED_WITHOUT_AN_ANSWER_CODES`, so a dead worker's too, ALP-1270), which send of a document is the last, so the only one an officer may retry (`otherSendRetryRefusal`: a credit note's Retry has a row of its own), when one send of a note settles another (`readNoteSettlement`, the one rule, which the failed-operation overview asks too), whether anybody has settled one, and the read the outbox, Retry, the nightly self-heal and the booking repair share. |
| `xero-outbox-held-copy` | The outbox's last look before any Xero call: a copy of a document an officer resolved, or one Xero never answered for, is closed unsent, and a refund note, or a group's replacement invoice, waits (`INV-INT-025`, `INV-INT-058`). |
| `xero-invoices-by-reference` | The one look for the invoices Xero holds under a reference: an entrance fee's, a subscription's, and a cancelled booking's (ALP-1270). |
| `xero-cancelled-invoice-in-doubt` | Before a cancelled booking's invoice operation closes as "nothing owed": where an earlier send of it went unanswered, the app looks in Xero by reference, and the row stays held if an invoice is there or Xero cannot be asked (ALP-1270, `INV-INT-058`). |
| `xero-operation-queue-type-hint` | Which kind of document an operation is, from its queue type or else its key, and every key one document can carry (`documentKeys`): a booking change's account credit note is queued under one name and retried under another, and a Retry from before ALP-1270 says nothing else of what it is. The retry groups, the failed-operation overview, Resolve, Retry and the booking repair all ask here. |
| `xero-requeue-key` | Leaf, pure: the key that ties an officer's queued retry to the operation it repeats. |
| `xero-unanswered-exit` | Leaf, pure: how an officer settles each kind of create Xero never answered, whichever way the look in Xero goes (ALP-1198). The Xero screens show it; the resolve route refuses by the same rows. |
| `xero-unanswered-write-alert` | Tells the officers once of each invoice, credit note, payment, allocation or bank transaction Xero never answered for (ALP-1198), stored so the payments cron can send it again (`INV-INT-042`). |
| `xero-unrecorded-allocation` | The one look for an allocation Xero holds that the app never recorded, before it is sent again: a credit note's (ALP-1198) and cash credit's (#5204). |
| `xero-remainder-note` | The credit note an applied-credit allocation makes for credit no Xero note backs: its key, its rows, and the wait while Xero may already hold it (ALP-1198). |
| `xero-applied-credit-note-share`, `xero-applied-credit-allocation-provenance` | ALP-1430 (`INV-PAY-198`): how the inbound sync shares one credit note's allocation over the member's credits, and the one record that Xero holds it: an anchor on the Payment for a note the app made, or a link on each slice. |
| `xero-resolve-member-credit-note` | "Resolve by hand" on a credit note that backs a member's account credit: which rows ask for its number, the check, and the locked record of the note, its link and the credit's stamp (ALP-1198, `INV-INT-028`). |
| `xero-resolve-invoice` | "Resolve by hand" on a failed booking or extra invoice, whether or not Xero answered (ALP-1198, ALP-1295, `INV-INT-058`): which rows ask for a number, which may say instead that none is needed, and what the screen says. The answer is `xero-resolve-booking-invoice`'s or `xero-resolve-extra-invoice`'s; `xero-resolve-invoice-copy` holds the words. |
| `xero-resolve-booking-invoice` | Checks the number in Xero, then under `lock(1)` and the Payment row refuses a number if another row names an invoice. Otherwise it records the number and queues Retry. An unanswered send needs the amount sent. After a failed Retry that remembers it, the amount of any other unanswered send and the booking's current worth are also accepted. A refusal alone needs the current worth. That check counts the recorded fee as billed. "None is needed" uses `xero-resolve-mark`. |
| `xero-named-invoice` | What the booking invoice worker does with an invoice its operation names, by an officer (ALP-1198) or by the app itself (ALP-1294): reads it instead of creating another, forgets one voided since, and takes up its payments. In the link's own transaction it raises the treasurer's review task where the booking was cancelled meanwhile (`INV-PAY-136`, `INV-PAY-194`), and one where a named invoice already held money that is not the booking's card payment. |
| `xero-booking-invoice-mark` | An operation row that names its booking invoice before the booking is linked to it: the officer's mark, the app's own, written as soon as Xero answers (ALP-1294), and its clearing at the link. |
| `xero-booking-invoice-fences` | The bookings a create raises no invoice for, asked before Xero is asked for anything: settled another way, on the organiser's combined invoice, or cancelled owing nothing. |
| `xero-cancelled-booking-invoice` | A booking cancelled before it had its invoice (ALP-1294, `INV-PAY-194`): whether one is owed, the card money it records, and the credit notes queued once it is linked. The refund gap and its capture evidence come from one read (`readRefundCreditNoteGapWithEvidence`). A refund of a late capture belongs to its own receipt. A duplicate Xero never received cannot take another capture's refund when the invoice is linked. |
| `xero-cancelled-booking-credit` | The account credit a cancelled booking was paid with (`INV-PAY-194`): whether the member has all of it back, and how much of the kept part the allocation engine will not put on the invoice, so the treasurer does. |
| `xero-cancelled-booking-invoice-copy` | Leaf, pure: what that booking's closed operation says, which Retry reads back. |
| `xero-unrecorded-booking-invoice` | Leaf, pure: the errors of a booking invoice Xero made whose id could not be written on its operation, or whose link lost every wait for the database (ALP-1294). |
| `missing-refund-notes` | Queues the refund credit notes one card payment still misses, for the nightly self-heal and once a cancelled booking's invoice is linked. |
| `xero-resolve-extra-invoice` | A booking change's extra invoice: its number, checked and linked to the change under `lock(1)` and then the change's own keys, or "billed another way" under those keys alone. |
| `xero-hand-made-invoice` | The one check of an invoice an officer gives by number, shared with a failed card refund's reversal, and the one read of whether anything here already records it. An invoice whose reference names another booking, or a joining fee or subscription, is refused. |
| `xero-booking-invoice-reference` | Every reference the app writes on a booking's or a group's invoice, a joining fee's too, and the one reader of whether a reference names another booking or a membership fee (ALP-1198, `INV-SSOT-001`). |
| `xero-take-up-payments` | Reads an invoice the app has just linked, so money already paid on it is recorded as the invoice's own notice would. |
| `xero-resolve-answer` | The shape and the audit entry of a Resolve that asks for a number. |
| `xero-cooldown-refusal` | Recognises a call the app's own Xero cooldown refused before it left, so the send it stamped can be taken back. |
| `xero-supplementary-invoices` | Positive booking-modification delta invoices. Since #3530 (stage 2b) itemised from the edit's stored lines when they sum exactly to what the invoice bills; otherwise the single price-adjustment line, with the reason under `requestPayload.priceLines`. |
| `xero-modification-credit-notes` | Negative booking-modification credit notes. Itemised the same way, every sign inverted, only when the note returns the whole reduction (#3530). |
| `xero-modification-line-items` | The itemised lines on a booking-edit document (#3530): loads the codes the original invoice uses, renders one Xero line per stored line, one `Adjustment agreed with member: <note>` line per COMPLETED review share settled against the modification (stage 2c — how a parked edit's closure reads on its invoice or note), and the fee line; records `{source, reason, storedSumCents, sharesSumCents, billedCents}`. Selection is `booking-modification-document-lines` (pure); the per-line sentence is `booking-modification-lines`; the share rows are `edit-financial-review-charge-shape`'s. |
| `xero-hut-fee-line-codes` | Pure, no provider or database calls: the hut-fee item-code precedence (#1930 E4), extracted from `buildInvoiceLineItems` so the original invoice and the itemised modification documents code a night's money identically. |
| `xero-hut-fee-account-rule` | Leaf, pure and Prisma-free: the one item-and-account rule every hut-fee line follows (#5703, `INV-SSOT`). `applyHutFeeLineCodes` leaves `DEFAULT_HUT_FEE_ACCOUNT_CODE` off a line that carries an item code unless the club chose it; `hutFeeMappingLineCodes` applies it straight to one resolved mapping (refund and account-credit notes, the applied-credit mint, change-fee and price-adjustment lines, the kept late-capture invoice). `xero-default-hut-fee-account-census` fails on a bare `"200"` under `src/lib`. |
| `xero-entrance-fee-invoices` | One-off entrance-fee invoices per age tier. |
| `xero-group-settlement-invoices` | Combined ORGANISER_PAYS internet-banking invoice across joiner bookings. |
| `xero-group-settlement-invoice-outbox` | The combined invoice's outbox identity (#3642): the per-attempt CREATE key (attempt 0 keeps the pre-#3642 key), the VOID keys, the object-link shape, and the CREATE enqueue (`newAttempt` asks for a new invoice; otherwise the current attempt is returned or re-driven under its key). |
| `xero-group-settlement-invoice-lines` | The combined invoice's lines, built from the settlement's committed CONFIRMED children with each joiner's promotion lines (one per code, #3828), and their total; the create worker raises nothing unless it equals the settlement's (#3642). |
| `xero-promo-adjustment-lines` | The promotion lines of a booking invoice: one coded line per promo code, or one recorded aggregate fallback (#3828, `INV-MONEY-040`). |
| `xero-group-settlement-invoice-voids` | The combined invoice's replayable VOIDs — after the group is cancelled (`INV-PAY-035`) and after the settlement abandons it (`INV-PAY-105`, #3642) — and the one read of that invoice's state in Xero: both VOIDs read it first, so an already-void invoice completes and one carrying money alerts instead of failing for ever. Pre-#3642 code reads an abandon VOID row as a cancellation VOID and leaves it FAILED (fails closed; retry after roll-forward). |
| `xero-group-settlement-invoice-email` | The combined invoice's email fence under `lock(1)` (#4919): re-reads cancellation, binding, the organiser's "No emails" switch and the environment policy, then makes one bounded `emailInvoice` attempt, ended on the wire at its deadline (ALP-1198). A 429, a 408 or 5xx, a provider cooldown, a missed deadline, a late start or a lock wait past the timeout leaves the email owed for the outbox to re-drive with the same idempotency key. |
| `xero-invoice-helpers` | Shared date/allocation helpers for the six modules above. |
| `xero-account-class` | Leaf, pure: the ONE reading of a Xero account's CLASS (#2717), shared by the admin account pickers and the finance reports so they cannot come to disagree about what an expense account is. |
| `xero-account-mapping-keys` | Leaf, pure data: the ONE registry of account mapping keys (#2717) — label, description, the required list of account classes it accepts (`accepts`; each optionally narrowed to named types, and `hutFeeRefunds` accepts revenue or expense, #5235), default code, registered fallback, and which keys carry a Xero Item code. The admin picker, the API allowlist, `xero-mappings`, the setup checklist and the seed all derive from it, which is what makes `INV-INT-021`'s filter structural rather than policed. `mappingWriteViolation` is the write path's refusal rule for what the registry alone can see; `mappingCodeClassViolation` is the one question "is this code the right kind of account in this chart", asked by the save, the config import and the setup check. |
| `xero-account-mapping-write-checks` | What both writers of the mapping rows ask before they write (#5235): `changedMappingCodes` picks the codes a write sets or changes, `changedCodeRefusals` refuses one the chart does not list or shows is the wrong kind, and `accountMappingImportFindings` applies both, with the Opening Credits rules, to the config import against its stored chart. The save (`xero-account-mapping-save`) reads its chart through `fetchChartOfAccountsFromXero` when the stored one is stale. |
| `xero-account-mapping-save` | The Account Mapping screen's save, behind `PUT /api/admin/xero/account-mappings` (#5235, #5391): the account-class check and the Opening Credits refusals, then the writes in one transaction under the config-import key ([locking guide](../CONCURRENCY_AND_LOCKING.md#the-xero-account-mapping-save-takes-the-config-import-key-5391)). A refused save writes nothing. |
| `xero-applied-credit-mint-accounts` | Leaf, pure: where a minted remainder note for a noteless lot lands (#2717). It is the noteless remainder, not a manual grant that already queued its own note. `mintSliceMappingKey` still sends a noteless legacy `ADMIN_ADJUSTMENT` to `goodwillWriteOffs` and a member's own money to `hutFeeRefunds`; an opening credit (#4988) goes to the optional `openingCredits` mapping, which falls back to `hutFeeRefunds` while unset. The line coding beside it keeps an unconfigured club's note unchanged, marks the share the Opening Credits mapping itself coded as the note's one Exempt line, and a goodwill share on an expense account as a Sales tax on expenses line (#5917), never merged into an income line. Its reads (the chart, each category's tax) are `xero-mint-line-resolution.ts`, shared by both senders. |
| `xero-mint-line-resolution` | What a minted credit note's lines need read before they are sent (#4988, #5917), shared by the grant note and the remainder note: the note's treatment, the decision chart for a goodwill account, each category's tax, and the send's same-organisation check for both. |
| `xero-goodwill-expense-guards` | The settings rules that keep a goodwill line codable (#5917, `INV-CONFIG-010`): the mapping save's refusal and its in-lock drift check, the Sales tax on expenses clear refusal, the config import's warning and the health check's lines, all judged on the account the line names once a write lands. |
| `xero-chart-account-class` | Leaf, pure: the class the chart gives an account code (`chartAccountClass`, `expenseChartAccountNamed`), so "is this an expense account?" has one answer (#5917). |
| `xero-mapping-code` | Leaf, no imports: `normalizeMappingCode` (re-exported by the registry) and `chartAccountNamed`, the one lookup of a chart row by a mapping or line code (#5917). |
| `xero-chart-of-accounts-fresh` | The decision chart (#5235, #5917): the stored chart while fresh, else one fetch from Xero, with the organisation it was read for; the mapping save refuses by it and a goodwill line's tax is set by it. |
| `xero-tax-category-prerequisite-read` | The account-mapping save's read of a tax category prerequisite (#4988, #5917): Exempt for Opening Credits, Sales tax on expenses for a goodwill expense account, one rule and one sentence; and whether the club is registered now or later. |
| `xero-mappings` | Account-code / item-code resolution from `XeroAccountMapping`/`XeroItemCodeMapping` (with legacy fallbacks), entrance-fee categorisation and idempotency keys. `getResolvedAccountMappingWithFallback` applies a key's registered one-hop fallback (`INV-INT-021`), and `isCodeExplicitlyConfigured` is the one definition of a club having CHOSEN a code. |

### Contacts and membership

| Module | Owns |
| --- | --- |
| `xero-contacts` | `findOrCreateXeroContact`, contact create/update, name normalisation/matching, and `retryXeroWriteWithContactRepair` (invoice writes retry once after repairing a stale contact link). |
| `xero-contact-containment` | `INV-CONFIG-005`: the environment-role gate on every contact write, the unforgeable policy token the payload builders require, and `ensureXeroContactContained` — the durable proof that a contact a copy is about to invoice can no longer reach a member. |
| `xero-environment-write-gate` | Leaf: the fail-closed role gate `callXeroApi` consults before any Xero MUTATION, the read/write classification, and the one operator-facing refusal wording. Imports the role resolver and nothing else, so it can sit under `xero-api-client` without a cycle. |
| `xero-sandbox-contact-email` | Pure leaf: how a contained address is spelled, and the predicates that recognise one. No database, no environment, no role. |
| `xero-contact-containment-status` | The operator count for `/admin/environment`: how many contacts are contained, and how many held a deliverable address that was overwritten. |
| `xero-contact-cache` | `XeroContactCache` + per-contact group-membership cache primitives (no dependency on CRUD/bulk flows). |
| `xero-contact-groups` | Contact-group cache refresh, cache-backed reads, managed group sync on both grouping axes. |
| `xero-contact-group-writes` | The adds then removes of one member's managed group sync, each through `callXeroApi`; a remove-404 is already-absent success (`INV-INT-014`). |
| `xero-category-grouping` | The subscription-category axis (#5476): mappings, the pure resolver and the current-season category reads (`INV-INT-050`). |
| `xero-category-group-admin` | An officer mapping or clearing a category's group, with the one-axis-per-group refusal and its audit. |
| `xero-bulk-contact-sync` | Cursor-driven incremental contact refresh from Xero (`syncContactsFromXero`). |
| `xero-member-import` | Creates local members from cached contacts in mapped groups. |
| `xero-missing-contact-seeding` | `INV-INT-022`: the read-only census of unlinked person members, on both the email and the name axis. |
| `xero-missing-contact-seeding-run` | `INV-INT-023`: the bounded run, resolving each member through `findOrCreateXeroContact` with `requireAuthoritativeMatch`. Resolves nothing itself. |
| `xero-missing-contact-seeding-shape` | What both return, and the call-cost constants the chunk size is derived from. Imports nothing, so the admin panel can key its operator copy on these unions. |
| `xero-erased-member-contact-review` | `INV-INT-024`: which Xero contacts an erasure left behind. Reads only; writes nothing, calls no provider, and has no `POST` surface. |
| `xero-erased-member-contact-review-shape` | What that review returns. Imports nothing, so the admin panel can key its operator copy on the `ErasureKind` union. |
| `xero-erased-member-contact-status-check` | `INV-INT-024`'s live check: `getContacts` over the listed ids with archived included, one field of the answer kept, stamped on the retired link. Reads Xero; writes nothing to it. |
| `xero-contact-cache-freshness` | How old the contact cache is, asked in one place so the seeding census and the erasure review cannot disagree about one table. |
| `xero-contact-status` | `INV-SSOT`: which `contactStatus` values count as a live contact, including Xero's `GDPRREQUEST`. One classifier for the census, the group import and the erasure review. |
| `xero-duplicate-contacts`, `xero-contact-link-mismatches`, `xero-contact-sync` | Admin diagnostics: duplicate detection, link-mismatch snapshots, contact update payload builders. |
| `xero-membership-sync` | Subscription status per season derived from Xero invoices; incremental `refreshAllMembershipStatuses` driver. |
| `xero-subscription-invoice-match` | Which Xero invoice is a membership subscription for a season, and how strong the match is. |

### Repair, hardening, admin

| Module | Owns |
| --- | --- |
| `xero-inbound-reconciliation` | Stored-event worker + per-entity reconcilers + incremental cursor reconciliation (see Flow 2). Split into cohesive `xero-inbound/*` sub-modules (#1208 item 1 / #1270, entry re-exports the public surface); see refactor item 1 for the module map. |
| `xero-booking-repair` | Booking-vs-Xero audit and self-repair (see Flow 3). CLI entry: `scripts/xero-booking-repair.ts`. Split into cohesive `xero-booking-repair-*` sub-modules (#1208 item 2, entry re-exports the public surface); see refactor item 2 for the module map. |
| `xero-hardening` | Historical `XeroObjectLink` backfill, stale canonical-link cleanup, the emailed reconciliation report, repeated-failure alerting. Split into cohesive `xero-hardening-*` sub-modules (#1208 item 5, entry re-exports the public surface); see refactor item 5 for the module map. Cleanup and the report's drift classifications are source-aware for Stripe per-delta refund notes (#2901): see "Repairing Stripe refund-note links" under Flow 3. |
| `xero-refund-note-link-repair` | Dry-run-first operator repair for Stripe per-delta `REFUND_CREDIT_NOTE` links damaged by the pre-#2901 cleanup loop: unconditionally deactivates local mirrors of notes VOIDED/DELETED in Xero, reactivates wrongly deactivated links (recorded-status only, never past the note-eligible cash — `resolveRefundNoteEligibleCash`, #2902/INV-PAY-050 less late captures Xero never received, #3635 — with notes resolved in Xero counted as coverage; landing short is applied honestly and the self-heal reissues the remainder), refuses payments with a still-executable credit-note operation (queued/running/awaiting-payment, failed-but-retryable, or a queued retry of one). No provider calls; `--apply` is bound to reviewed payment ids. CLI entry: `scripts/xero-refund-note-link-repair.ts`. Runbook: "Repairing Stripe refund-note links (#2901)" under Flow 3. |
| `xero-deleted-payment-link-backfill` | `INV-INT-031`'s one-off backfill. Dry run (the default, changes no link) pages Xero's DELETED payments, or asks about each `--payment` id directly, and lists every active local payment link that points at one; `--apply` confirms each listed candidate again and retires through the inbound reconcile's own guarded write (`xero-inbound/deleted-payment-links.ts`). Read-only at Xero. CLI entry: `scripts/xero-deleted-payment-link-backfill.ts`. See "A payment deleted in Xero (#4531)" under Flow 2. |
| `xero-refund-note-status-recorder` | Read-only provider GETs that record each linked refund credit note's live Xero status onto ALL of its local links, active or not (`--record-statuses`; run automatically before `--apply`). Exists because inbound reconciliation structurally cannot stamp a status onto an inactive link, and the repair never reactivates an unknown-status note. |
| `xero-refund-note-status` | The one home for "does this credit-note status still count as refund coverage?" (`VOIDED`/`DELETED` do not) and for reading a link's recorded status — shared by the inbound contribution math, `sumCoveredRefundCreditNoteCents`, cleanup, the drift report and the operator repair so no path can disagree (#2901). Also "does this create row count toward coverage?" (`countsTowardRefundNoteCoverage`, #4265): only its own note, never a refund request's. |
| `xero-resolve-refund-note` | "Resolve by hand" on a FAILED payment refund-note create that names no note (#4421, `INV-INT-028`): which rows ask for the Xero note's number (`refundNoteResolveShape`, `resolveCreditNotePrompt`), the note's check (reusing `verifyHandMadeRefundNote`), the `lock(1)`-then-Payment-row claim that records it on the row and as the payment's link (`writeHandMadeRefundNoteLink`), refusing a retry that ran or a note any other create row or link records, and the withdrawal that retires both (alerting if it fails). It also carries the resolve route's refund-note half (`resolveRecordingRefundNote`, `withdrawRecordedNoteOrAlert`, `answerExistingResolveMark`), and `xero-operation-resolve-guards.ts` its other pre-mark checks and plain mark writes, so the route stays a thin handler. Its words live in `bank-refund-void-follow-up-copy.ts`; the operator reason bounds in `xero-operation-resolution.ts`. |
| `xero-resolve-reversal-invoice` | "Resolve by hand" on a failed card refund's reversal invoice (ALP-1102, `INV-INT-054`): the operations list's question (`readResolveReversalPrompts`), the check of the invoice the officer made (`verifyHandMadeReversalInvoice`, sharing its reading rules with the refund note's in `xero-hand-made-document`), and the `lock(1)`-then-Payment-row claim that links it or records that none was made. The same claim records the invoice made in place of one voided in Xero, on a finished row too (ALP-1160). Its words live in `xero-resolve-reversal-copy.ts`; which rows are still unsaid is `xero-card-refund-reversal-outbox.ts`'s. |
| `xero-credit-sync-checker` | #2501 detect-and-warn reconciliation of **applied account credit**: compares each booking's stamped `BOOKING_APPLIED` sum (BookingApp's known credit, the same figure the #2483 email nets from) against its live Xero invoice `amountCredited`, and warns admins on drift with the exact per-booking amount. Read-only, idempotent, fail-safe. See "Credit-sync drift checker" below. |
| `xero-cancelled-credit-told` | ALP-1408 (`INV-PAY-194`): what officers were told of a cancelled booking's credit in Xero. Stores each change's alert as owed, with the position it leaves, in the inbound repair's transaction; sends it after the commit; and tells the drift checker which positions were told. |
| `xero-cash-credit-conversion`, `xero-cash-credit-backing`, `xero-cash-credit-mismatches`, `xero-cash-credit-deductions`, `xero-cash-credit-earlier-grants`, `xero-cash-credit-grant-deductions`, `xero-cash-credit-overlap-mark`, `xero-cash-credit-named-deduction`, `xero-cash-credit-duplicate-limits` | #5204, #5682: turning a document into credit (the cap, the fresh Xero read, the document key), what each document still backs, the queue's out-of-step flags, an officer's deduction of backed credit, the earlier own-money grants that may be the same money and what was deducted from them, finance's mark that such an overlap was sorted in Xero, a deduction that names the duplicate it is for, and the words for refusing one of those two beside the other. See "Turning a document into credit (#5204)" below. |
| `own-money-receipt`, `own-money-overpayment-payload`, `xero-own-money-overpayment`, `own-money-receipt-findings` | #5527: a member's own money recorded as a Xero receive overpayment: the waiting-lot rule and the queueing, the outbox payload, the worker that creates or adopts the receipt and stamps the lot, and the unmatched and possible-duplicate checks. See "A member's own money recorded as a receipt (#5527)" below. |
| `xero-cash-credits` | #5204: the snapshot of unallocated receive overpayments and prepayments (`XeroCashCredit`) and the finance queue read from it. Read-only toward Xero; a refresh reads every page before it writes, and an older read never overwrites a newer one. See "Unallocated overpayments and prepayments (#5204)" below. |
| `xero-cash-credit-slices`, `xero-cash-credit-allocation`, `xero-cash-credit-refusal`, `xero-cash-credit-problems`, `xero-cash-credit-return-payload`, `xero-applied-credit-removal-outbox` | #5204: credit backed by one of those documents. The ledger side of a spend and a hand-back (slices, return records, the queued return), the Xero side (allocate at spend, remove at return), the refusal codes and words, the one judgement of what needs finance that the queue and the repair check both read, the return's outbox payload, and the outbox's one branch for a deallocation or a return. See "Spending and returning backed credit (#5204)" below. |
| `xero-cron-runner` | Maps each Xero cron task to its worker above, records `CronJobRun` rows, gates on module + connection. |
| `xero-admin-failures`, `xero-admin-health`, `xero-record-activity`, `xero-admin-cache` | Admin overviews: failed-operation triage states, missing-invoice/missing-credit-note health snapshot, per-record activity timeline, cached chart-of-accounts/items. |

### HTTP surface

- `POST /api/webhooks/xero` — HMAC-verified event intake (Flow 2). A
  valid-signature **empty-events** POST is Xero's intent-to-receive (ITR)
  validation ping: the route records a `WebhookValidationReceipt` marker
  (receipt time + a non-reversible fingerprint of the resolved webhook key) so
  the setup wizard can prove the round-trip, then returns 200 (#2081).
- `GET /api/admin/xero/webhook/verify-status` — the wizard's webhook **Verify**
  poll + amber-badge source. Freshness-scoped and key-bound: green only for an
  ITR marker newer than a server-issued verify-start AND matching the currently
  stored key's fingerprint (so a stale marker or one under a replaced key never
  satisfies a new verify). Any admin may read; the key write is Full-Admin-only.
- `POST /api/cron/xero?task=memberships|outbox|retries|inbound|backfill|link-cleanup|bank-refund-voids|report|credit-sync|credit-note-mirror|cash-credits|all`
  — `CRON_SECRET`-gated; `all` runs the tasks in that order; `backfill` also
  runs `link-cleanup` by default. Tasks needing a connection are skipped (and
  recorded as SKIPPED) when Xero is disconnected or the `xeroIntegration`
  module is off. `credit-sync` (#2501) additionally self-throttles: a completed
  pass suppresses further Xero reads for ~20h, so bundling it into a frequent
  `all` cannot burn the daily Xero quota.
- The admin routes under `/api/admin/xero/**` and `/api/admin/members/[id]/xero-*`
  — OAuth connect/callback/disconnect, status/health/usage, operations list +
  retry/requeue/resolve/mark-non-replayable/mark-failed/reset-stale-running, inbound-events
  list + replay, contact tooling (search/import/sync/duplicates/mismatches),
  mappings, record activity.

## Data model

| Table | Role |
| --- | --- |
| `XeroConnection` | Single row (id `default`): the connected tenant, the access token's expiry and the only refresh lease. No secret. |
| `XeroSyncOperation` | The ledger. `direction` INBOUND/OUTBOUND, `entityType`, `operationType`, optional `localModel`/`localId`, `idempotencyKey`, `correlationKey`, `replayable`, error fields, redacted request/response payloads, resulting Xero object identity, manual-resolution override fields, and `queueType` (the indexed outbox discriminator, set at enqueue from `requestPayload.queueType` and never updated; the outbox claims from it, #1271, #5228). **Status machine:** `PENDING → RUNNING → SUCCEEDED | FAILED`, plus `WAITING_PAYMENT → PENDING` for supplementary invoices held until their Stripe payment settles. Claims are optimistic `updateMany` transitions, so concurrent workers cannot double-run a row. |
| `XeroObjectLink` | Local record ⇄ Xero object links with a `role` (e.g. `PRIMARY_INVOICE`, `REFUND_CREDIT_NOTE`, `CONTACT`, `ENTRANCE_FEE_INVOICE`) and `active` flag; unique on (local, xero, role). Canonical single-active scopes are enforced on upsert. |
| `XeroInboundEvent` | Stored webhook/admin events, and the reading of an invoice a close as "The money never arrived" owes (`late-cash-reread.ts`, `INV-PAY-188`). **Status machine:** `RECEIVED → PROCESSING → PROCESSED | FAILED` (FAILED retried after a backoff; PROCESSING past the webhook lease is taken over automatically, `INV-INT-039`). Unique `correlationKey` makes webhook delivery idempotent. |
| `ProcessedWebhookEvent` | Provider-scoped processing dedupe (`source`+`eventId` unique); the inbound worker claims a row before reconciling and releases it on failure. |
| `WebhookValidationReceipt` | One row per provider recording the last valid intent-to-receive (ITR) validation ping (#2081): `validatedAt` + a non-reversible SHA-256 `keyFingerprint` of the webhook key that signed it (never the key). Drives the wizard's freshness-scoped, key-bound webhook Verify and the persistent amber "webhooks not configured" badge. |
| `XeroSyncCursor` | Incremental checkpoints per (`resourceType`, `scope`) for contact/membership/invoice reconciliation. |
| `XeroCashCredit` | #5204: one row per Xero receive overpayment or prepayment the refresh has seen, with its contact, currency, date, total and remaining balance in cents (in that currency) and when the read that wrote it began (`syncedAt`). Never deleted; a document Xero no longer lists as open keeps a zero balance. #5527: on the app's own receipt, the lot (`appReceiptMemberCreditId`) and bank transaction (`xeroBankTransactionId`), set together and never by the refresh, and the last reconciliation read (`bankReconciled`, null while unknown; `bankTransactionDeletedAt` once Xero says the bank transaction is deleted, after which it is not read again). |
| `XeroContactCache`, `XeroContactGroupCache`, `XeroContactGroupMembershipCache` | Local snapshots of Xero contacts and group memberships (feed admin tooling, member import, group sync). |
| `XeroApiUsageDaily`, `XeroApiUsageEvent` | Metered API usage vs. the daily budget; rate-limit hit tracking. |
| `XeroAdminCache` | TTL cache of chart-of-accounts and items per tenant. |
| `XeroAccountMapping`, `XeroItemCodeMapping` | Operator-configured account/item code mappings resolved by `xero-mappings`. |

## Flow 1 — Outbound financial documents (the outbox)

Business flows that create money artefacts (booking paid, refund approved,
modification settled, membership cancellation approved, group settlement
raised, entrance fee due) enqueue an operation and kick the worker. Nothing
talks to Xero inside a business transaction.

```mermaid
sequenceDiagram
    autonumber
    participant BIZ as Business flow<br/>(booking-create, stripe-webhook-service,<br/>booking-cancel, refund admin, ...)
    participant OB as xero-operation-outbox
    participant DB as Postgres<br/>(XeroSyncOperation / XeroObjectLink)
    participant DOM as Document module<br/>(xero-booking-invoices, xero-credit-notes, ...)
    participant CT as xero-contacts
    participant API as xero-api-client
    participant XERO as Xero

    BIZ->>OB: enqueueXero*Operation(...)
    OB->>DB: existing-link / duplicate checks,<br/>INSERT op (PENDING or WAITING_PAYMENT,<br/>requestPayload.queueType, idempotency key)
    BIZ--)OB: kickQueuedXeroOutboxOperationsIfConnected({limit:1})<br/>(after commit; cron ?task=outbox sweeps the rest)

    Note over OB: Supplementary invoices held as WAITING_PAYMENT are released<br/>to PENDING by stripe-webhook-service when the payment settles;<br/>the waiting-invoice reaper (POST /api/cron/payments) releases one<br/>whose kept payment already arrived, keeps one a treasurer is still deciding,<br/>moves one a later request carries onto it (#3403),<br/>and retires one (14 days, or 24h after a<br/>decline) only once the pay door is closed; a late capture re-queues<br/>a retired one, or alerts where issuing it is unsafe (INV-PAY-104).

    OB->>DB: claim: updateMany(id, status=PENDING,<br/>expected entity/operation) → RUNNING
    OB->>DOM: dispatch on queueType (17 types)
    DOM->>CT: findOrCreateXeroContact(member)
    CT->>API: callXeroApi(withXeroRetry(...))
    API->>XERO: create/search contact
    DOM->>API: create invoice / credit note / allocation<br/>(retryXeroWriteWithContactRepair on stale contact)
    API->>XERO: POST document
    XERO-->>DOM: document id / number
    opt Stripe already settled
        DOM->>XERO: record payment against invoice /<br/>credit-note payment for refunds
    end
    DOM->>DB: completeXeroSyncOperation(SUCCEEDED,<br/>redacted response, upsert XeroObjectLinks)
    alt failure
        DOM->>DB: failXeroSyncOperation(FAILED + error code/message)
        Note over DB: surfaced in admin failures overview;<br/>replayed via retry/requeue (below) or repair (Flow 3)
    end
```

The queue types (`XERO_OUTBOX_QUEUE_TYPES` is the one list): entrance fee,
booking invoice, booking invoice update, refund credit note, account credit
note, supplementary invoice, modification credit note, modification account
credit note, credit-note allocation, applied-credit allocation, applied-credit
deallocation, membership-cancellation credit note, membership-cancellation
contact update, group-settlement invoice, group-settlement invoice void,
membership subscription invoice, kept late-capture invoice (#3635), and later
ones listed in `xero-operation-outbox-payload.ts`, among them the Stripe fee
posting, payout transfer and payout return transfer (#4997, below).

**A card booking paid entirely by account credit (#3836, `INV-PAY-024`)** is
confirmed at $0 and invoiced at its full price, like every card booking, so the
credit is all that pays the invoice. The invoice operation allocates it with
the same engine a card-and-credit booking uses (#1641,
`allocateAppliedCreditForBooking`), on the raise and on every replay: a payment
that captured nothing (`isCreditOnlyCardPayment`) passes the cash-captured gate
without its status being read: every credit-covered settle writes it
`SUCCEEDED` and a cancel leaves it so, on the paid path. The engine's stamps,
unique slices and per-slice links make every re-run allocate nothing more. The
engine is also the one gate for a cancel (#3836, bank transfers included): on a
`CANCELLED` booking, or one with a restore row, it only finishes slices already
committed - which the cancel's clearing note was sized net of - and never plans
or mints new ones, so the invoice is never credited both by a clearing note and
by an allocation. The repair pass's cancelled-open-invoice arm waits while the
booking's invoice or applied-credit allocation operation is unfinished. The
inbound credit-note repair writes the ledger's applied credit to the payment's
`creditAppliedCents` uncapped: the old cap at the card amount ($0 here) zeroed
it, and a cap at the booking's worth would cut a booking reduced before #3809,
which keeps all its credit at a cancel (owner decision, 4 Oct 2026); the worth
cap belongs to the cancel alone, for #3809's bookings. A mirror the old cap
already clipped to the card amount is read from the ledger by the cancel, its
preview and the refunded-card restore (`cancelTieredAppliedCreditCents`). An invoice raised
before #3836 is left owing until the booking repair pass's
`UNALLOCATED_APPLIED_CREDIT` finding queues the applied-credit allocation
operation (`docs/MAINTENANCE.md`); a cancelled one is never queued, since the
cancelled-open-invoice arm clears its invoice with a note instead. After a cancel the restored
credit is noteless until spent (#2717), as for a bank transfer.

**An applied-credit deallocation has one producer**: `giveBackAppliedCredit`
(`member-credit.ts`), the give-back of applied credit that the pre-payment
clamp, a credit-paid booking's financial-review share (#3791, `INV-PAY-113`)
and a credit-paid booking's ordinary price reduction (#3809, `INV-MOD-011`) all
go through. Where a booking's credit is allocated against its invoice beyond
the new applied figure - a bank transfer's (#1620) or, since #3809, a card
booking's (#1641), decided by the allocation slices and not the payment's
source - it queues the deallocation in
the same transaction as the ledger row, and the PENDING row fences the inbound
applied-credit repair until it converges, so an inbound sync cannot pull the
given-back credit back up to Xero's figure. It never deallocates on a CANCELLED
booking, whose invoice must not reopen. A review share then reaches Xero the way
an ordinary price reduction does (`dispatchEditReviewAccountCreditXero`), held
to three invariants for an issued invoice: the invoice less its reduction notes
is the booking's price, Xero's due is the app's owed, and the member's Xero
credit (counting noteless rows minted when spent, #2717) is the app's. So an
invoice-allocated modification credit note takes off the whole reduction
(`reviewInvoiceReductionCents`: the re-price's drop on an unpaid booking, the
agreed share on a covered one), the unallocated account note is raised only for
minted credit, and on a cancelled booking nothing but that minted note is sent:
given-back credit there is a noteless row, as the cancellation's own restore is.
A captured payment's share on a cancelled booking - card, bank-transfer
hand-back or minted credit - is netted against what the cancellation returned
first (#3835), and whatever its route raises follows the netted figure. Since
#3880 the card refund and the bank-transfer hand-back raise what the paid
cancellation's own card refund raises (`INV-SSOT`): a `REFUND_CREDIT_NOTE` on
the payment (`enqueueXeroRefundCreditNoteOperation`), unallocated and settled by
its own refund payment from the card clearing or bank-transfer refund account,
worded by the route (`INV-PAY-101`), or *Refunded in cash* when the officer
answers "In cash" on a hand-back (#3935, `INV-PAY-116`: `noteWording` on the
payload, words only, never in the key or the settlement) - so the cancelled
invoice is never reopened and the clearing or bank account has a document for
every cent that left. The
hand-back's row is queued inside the completion transaction, after its ledger
allocation, so it commits or rolls back with the money; the card refund's is
queued after the Stripe call, since a note is capped at the cash Stripe has
refunded (a lost one is uncovered cash, which the Stripe self-heal raises). It
is sized to the netted capture part, capped by the payment's uncovered refunds
as every refund note is. Only the OUTBOX row's correlation key carries the
review task (`reviewTaskKeyParts`), so sibling reviews' equal refunds queue a
row each and a replay finds its own queued row; the note's Xero idempotency key
is the payment's watermark key with no task, as every refund note's is, so a
crashed raise, a retry and a repair of the same cash still converge on one note
(`INV-PAY-111`). Two rows sized off the same recorded coverage would therefore
get one note: a run sizes only while no other live refund-note run on the
payment is RUNNING (`assertNoRefundCreditNoteInFlight`) and otherwise waits in
PENDING. A bank-transfer payment is noted per refund like a card: the task rides
the row's payload, and the note's link is stamped `perDelta`, stays active
beside its siblings and is never the payment's one canonical note: no writer
records it in `Payment.xeroRefundCreditNoteId`, every reader of that field takes
it through `canonicalRefundNoteFromField` (a field naming one counts as none),
and the booking-repair pass ignores it. Its field backfill and conflict check
judge that from the payment's own links, active or not, as the pointer adoption
does; its other checks read the active links (ALP-922). The row of a per-refund note records its
watermark and `perDelta` mark too, so a retry of an inline row the operator's
retry created is still a per-refund run. A `CANCELLED_BOOKING_HAND_BACK`'s own
note is queued inside its completion transaction, as the review's hand-back is,
and takes the same cash words, as does a card shortfall's bank part (#5739,
`INV-PAY-116`). The
applied-credit part given back beside it takes no document: like the
cancellation's own restore it is a noteless credit row, minted a note when spent
(#2717), so the member's Xero credit lags the app's by exactly those rows until
then. A booking with no invoice (settled in cash) raises nothing, as a note
against no invoice could never succeed. For #3791's modification notes, by
contrast, each note's correlation and Xero idempotency keys carry the review task
(`reviewTaskKeyParts`), so sibling reviews of one edit raise a note each, and a
review's allocated note waits, returned to PENDING with the reason kept in
`lastErrorMessage`, while the payment's deallocation is PENDING or RUNNING. A
FAILED or PARTIAL deallocation only moves on an operator retry, so the note
fails instead, naming it: retry the deallocation, then the note. Since #3809 an
edit's own modification note waits the same way: a paid booking's price
reduction gives back applied credit through the same deallocation - all of a
credit-paid booking's tiered reduction, or what a card-and-credit booking's
card basis could not return - and `queueXeroBookingEditSettlement` takes it as
`appliedCreditGiveBackCents`: always an allocated note of its own, worded as
account credit - alone where nothing else was refunded, or beside a bank, cash,
or invoice-correction modification note, or beside the refund note a Stripe card
refund raises (#3993), or beside a credit election's unallocated one, since one
note names one method (`INV-PAY-101`). Since #3993 a Stripe card refund of a
price cut, an ordinary edit and a live booking's edit review alike, is that
cancellation refund note: unallocated, settled from the Stripe clearing account,
capped by cash evidence, and queued only after the `PaymentRefund` row exists.
Bank, cash, and invoice-correction notes stay allocated modification notes, and
are not created when the original invoice owes less than the note. During a
deploy the previous colour can still raise a modification note for an edit it
handles; the repair tool then reports that row for an officer and does not
offer its retry. After a rollback, an edit that has only the refund note is
reported as a missing modification credit note for manual review, and that
finding is not applied automatically. Officers must not raise a modification
note for those refunds. The operator remedy for a case that already has both
notes is in [Maintenance](../MAINTENANCE.md). It rides the per-share key slot
(`reviewTaskKeyParts`) under the scope `applied-credit-give-back` (nested under
a review task's where there is one), so one key identifies it everywhere: the
edit's own note never answers for it, and the repair pass reads it only there,
so it can never mint a second. A card booking's deallocation that meets a slice
whose #1641 allocation is still in its invoice operation waits rather than
failing. So the invoice reopened by the deallocation
is closed again and no unallocated note is raised for it. The note is queued
after the commit, as every edit's is; if that queue fails, the repair pass
(`MISSING_MODIFICATION_CREDIT_NOTE`) re-queues it at the give-back the edit's
history row records - none where the tier gave nothing back - never at the
whole reduction. A card-path booking paid entirely by credit has its credit
allocated too since #3836, so it deallocates the same way; one invoiced before
#3836 whose allocation has not yet run has none to release, and there the note
alone takes the give-back off the invoice. Every
guest-removal door queues this leg through `queueGuestRemovalXeroSettlement`,
the consent decline and expiry included, which before #3809 queued nothing.
A note worded as account credit moved no cash, so the inbound credit-note sync
leaves it out of the fold of modification notes into a payment's refunded total
(`noCashModificationNoteIds`), as it does #3954's billed-offset note below. The
repair pass reads each scoped side note - the give-back's, and the billed
offset's - apart from the edit's own, so none hides another
(`withoutScopedSideNotes`), and verifies or queues each under its own scope
(`addScopedSideNoteFindings`).

**Deploy note (blue/green, #3791).** A review's note carries `reviewTaskId` in
its outbox payload, which the previous release ignores: it would raise the note
under the anchor's unscoped keys and without waiting for the deallocation.
Before the old colour's workers stop, drain or pause the outbox's modification
credit-note rows written by the new release (or stop the old workers before the
new release completes its first financial review). The outbox claim filters on
known queue types only, so the alternative is a queue type of its own for review
notes; that was not added. Since #3809 an edit's own modification note (no
review task) waits on the deallocation too, which the previous release does not
do, and a give-back beside a refund raises a second, scoped note: the same
drain or pause covers both.

**Deploy and rollback note (#3880).** The release before this one keeps one
active refund note per bank-transfer payment: a later write of a refund-note
link on that payment leaves active only the note its `xeroRefundCreditNoteId`
names (with the field empty, the note written); with the field empty it takes
any active note as the payment's one note, so a later cancellation hand-back is
skipped as "already linked"; and its worker raises a review's queued row as that
one note (no `perDelta` mark, recorded in the field). So, as for #3791, stop the
old colour's outbox workers before the new release completes a review's refund
on a cancelled booking. Before rolling back: (1) let every `CREDIT_NOTE` row on
a `Payment` whose payload carries `reviewTaskId` finish, whatever its queue type
(an operator's retry runs inline under a row with none), and mark a failed one
resolved in Xero, until this read-only list is empty:
`SELECT id, "queueType", status FROM "XeroSyncOperation" WHERE "localModel" = 'Payment' AND "entityType" = 'CREDIT_NOTE' AND "requestPayload"->>'reviewTaskId' IS NOT NULL AND status IN ('PENDING', 'RUNNING', 'FAILED', 'PARTIAL')`;
(2) list the per-refund notes,
`SELECT "localId", "xeroObjectId", active FROM "XeroObjectLink" WHERE role = 'REFUND_CREDIT_NOTE' AND metadata->>'perDelta' = 'true'`.
None: the rollback is safe. Any: the old code can switch those links off, so
roll back only if needed and, after rolling forward again, list them once more.
A listed link that is inactive while its note is still live in Xero (not VOIDED
or DELETED) must be set active again by hand
(`UPDATE "XeroObjectLink" SET active = true WHERE role = 'REFUND_CREDIT_NOTE' AND "localId" = '<payment>' AND "xeroObjectId" = '<note>'`):
nothing in the app does it, as the inbound reconcile reaches only active links.
Then check that each of those payments' `xeroRefundCreditNoteId` names its
cancellation's note or is null, and that a hand-back completed meanwhile has its
note.

**Retry taxonomy** (each layer is distinct — do not conflate when changing):

1. **Transport** — `withXeroRetry` retries 429/5xx/408 in-process with backoff;
   `callXeroApi` meters usage and trips process-local cool-downs
   (`XeroDailyLimitError`, `XeroTransientOutageError`).
2. **Stale contact repair** — `retryXeroWriteWithContactRepair` repairs the
   member↔contact link once and retries the write. Before the retry it
   replaces the row's stored request with the caller's `buildRequestPayload`.
   On a queued row that payload must keep every field the outbox and Retry
   read, `queueType` first (#5221, `INV-INT-037`). The outbox's own give-back
   puts back the queued request it claimed when the stored one is not a queued
   request any more, but an officer's Retry that keeps the stored request
   requeues only one that is, and refuses otherwise (#5228, `INV-INT-041`).
3. **Operation replay** — a FAILED ledger row is never auto-retried by the
   outbox loop (it only claims PENDING). Admins either replay immediately
   (`retryXeroSyncOperation`) or queue a background REQUEUE wrapper
   (`enqueueXeroSyncOperationRetry` → `processQueuedXeroOperationRetries`,
   cron `?task=retries`). Because FAILED is that terminal, an operation a
   process-global cooldown refused **before any HTTP** is no longer failed at
   all (#2423 review): it returns to PENDING with `startedAt: null`, the same
   un-claim the applied-credit busy collision uses, so the next cron re-drives
   work that never reached Xero. Otherwise the first failing operation of a
   batch armed the breaker and condemned operations 2..N of that same batch,
   un-attempted, to wait for an admin's Requeue. The give-back also restores
   the queued request the handler saved its execution request over (#5228);
   with no queued request to leave, the row is failed instead. The exception is
   a booking invoice refused at its applied-credit allocation: it is given back
   with the invoice already raised, and the replay reuses that invoice through
   `Payment.xeroInvoiceId` rather than raising another (#5368). It sends no
   second card payment either, and asks Xero for nothing: it writes the
   `INVOICE_PAYMENT` link for the card payment the first run recorded, through
   the completion's links, create-only, so a link already recorded for that
   payment (the inbound sync's, or one it retired) keeps its metadata and
   activity. The payment comes from the row when the give-back kept it there,
   else from the capture receipt's manifest under the payment's one key: an
   allocation Xero refuses for good leaves the row FAILED, and the outbox's own
   failure write replaces the handler's stored payment with the error, so the
   officer's Retry reads the manifest. A payment recorded against another
   invoice (the pointer cleared and the invoice raised again) is not linked.
   Limit: where neither holds the payment (the manifest's own write failed, or
   the run could not tell which capture paid), no link is written and the
   inbound invoice sync derives it from the invoice's `PRIMARY_INVOICE` link
   when Xero next reports the invoice (#5721).

   **What a PENDING outbox row holds (#5228, `INV-INT-041`).** The outbox
   claims a PENDING row from its `queueType` column and sends what
   `readQueuedOutboxRequestFor` reads from the stored request: a queued request
   for that column, or nothing. So every writer of PENDING leaves one, or
   writes nothing. `returnOutboxRowToPending` is the one guarded write: a
   stored request that is still a queued request stays (a handler's
   checkpoint, as the applied-credit and kept late-capture workers keep);
   otherwise the queued request the dispatch claimed is laid back over the
   stored record in the same compare-and-set on the stored request - what the
   handler recorded stays (the booking invoice's figures at link, which say
   which card captures its payment already holds), the latest attempt's over
   an earlier give-back's after a second refusal, but no stored key that
   changes how the queued request reads. Only the handlers' execution records
   (`creditNotes`, `allocation`, `invoices`, figures at link and the like, an
   explicit list) replace a value the claimed request holds; any other key,
   such as `refundRequestId` or `reviewTaskId` that dispatch reads directly,
   keeps the claimed value. With neither, it writes nothing. A supplementary
   invoice whose `createSending` says nothing was ever sent goes back without
   that stamp and without `invoices` (ALP-1125, `withoutUnsentCreate`), so its
   amount can still be raised. Only the stamp of the row's own claim can say so
   (ALP-1154): the previous version keeps a stamp it does not know as it sends,
   and "never sent" would hide that send. A FAILED row put back is unsent where
   Xero's stored answer refused its only send, and that answer ended the claim
   that sent it: a refused contact lookup in a later claim says nothing of it.
   A row put back unsent still keeps when Xero first heard its key, since a
   refusal used the key too.
   The writers, each with the suite that proves it
   (`xero-pending-writer-census.test.ts` names every file):

   | Writer | What it leaves | Proven by |
   | --- | --- | --- |
   | Enqueue (`startXeroSyncOperation`, `status: PENDING`) | its queued request; the column is read from it | `xero-pending-request-transitions.realdb.test.ts` |
   | Outbox cooldown give-back (breaker, daily limit, environment gate) | the stored request if still queued, else the claimed one laid over it; else the row fails | `xero-cooldown-giveback-queued-request.realdb.test.ts`, `xero-outbox-fail-fast.test.ts` |
   | Outbox busy-wait give-back (applied credit, notes waiting their turn) | as the cooldown give-back | `xero-operation-outbox.test.ts` |
   | Officer Retry in place (`requeueOutboxRowForRetry`, applied-credit Retry) | a rebuilt queued request, or the stored one if queued; else 409, row left as it is | `xero-pending-request-transitions.realdb.test.ts`, `xero-operation-retry.test.ts` |
   | Officer REQUEUE row and its drain | the REQUEUE row has no queue type and the outbox never scans it; its drain is the Retry above | `xero-stuck-queued-request.realdb.test.ts` |
   | Kept late-capture requeues (paid another way, approval) | the stored queued request; else held for an officer or left PARTIAL | `xero-kept-late-capture-invoice.test.ts` |
   | Supplementary-invoice revival (CANCELLED → PENDING) | the stored queued request, matched on the column; unreadable is refused | `xero-operation-outbox.test.ts`, `late-capture-kept-xero.test.ts` |
   | WAITING_PAYMENT releases (supplementary, organiser refund notes) | the enqueue's queued request: these rows were never dispatched | `xero-pending-request-transitions.realdb.test.ts` (supplementary); organiser refund notes are only named in `xero-pending-writer-census.test.ts` |

   A stale reset never writes PENDING: a dead worker's row goes to FAILED (a
   stuck PARTIAL repair to PARTIAL) with its request, response and Xero ids
   kept, and Retry finishes it (`xero-stale-request-recovery.realdb.test.ts`).
   Rows a give-back left stuck before #5228 are not sent from a guess: the
   scan leaves them out (`NAMES_NO_QUEUE_TYPE`), so they never fill a batch
   ahead of the work behind them, the run counts them (`unclaimableRequest`,
   an amber cron warning), and the owner's
   `pnpm run xero:stuck-queued-report` lists them and prints the command that
   fails them; `--release <ids>` fails exactly the reviewed ids, and refuses,
   releasing nothing, unless they are exactly the releasable rows then
   (#5368), for an officer's Retry, which bills only what is still uncovered
   (`xero-stuck-queued-request.realdb.test.ts`,
   `xero-released-refund-current-cap.realdb.test.ts`; runbook in
   [`MAINTENANCE.md`](../MAINTENANCE.md#release-xero-outbox-rows-stuck-without-a-queued-request-5228)).

   **A retry that claims the original must give it back (#3462).** A retry
   branch that has to stay visible to the settle-time fences while it runs
   (the booking invoice, #2262 H3) claims the original row FAILED/PARTIAL →
   RUNNING through `runWithClaimedOriginal`, the one place that claims and
   abandons. From then on the handler owns completion. If it throws before it
   records an outcome — a contact refusal, a missing account mapping — the
   claim is abandoned: `failXeroSyncOperation(claim, ..., { retryClaim: true })`
   returns the row to FAILED with the run's error, guarded on the claim itself
   (still RUNNING, still this run's `startedAt`), so a row the handler already
   completed is never overwritten. Before this, such a throw left the original
   RUNNING for ever, where neither Retry nor Requeue applies. The REQUEUE row's
   own failure names the original and reads its status after the attempt. It
   says "back to FAILED" only when this retry claimed the original and the
   abandon really wrote (`retryAbandonedItsClaim`); a branch that never claimed
   it gets "is FAILED; fix the cause, then requeue it". A REQUEUE row is never
   replayable itself, because replaying a replay compounds the state.

   **A PARTIAL repair claims its row too (#4256, #4259).** The PARTIAL invoice
   payment repair, the PARTIAL refund-note repair and the PARTIAL
   modification credit-note repair run through the same helper in its
   PARTIAL-only mode. The claim needs the row PARTIAL,
   unresolved and replayable, so an officer's resolve or mark non-replayable,
   or a second retry, landing after the retry's read makes it lose: nothing is
   written and Xero is not called. Before this, the zero-cash repair completed
   the row SUCCEEDED over such a mark, and two retries both reached Xero,
   stopped only by the payment's idempotency key. The invoice repair now closes
   its row: SUCCEEDED, or PARTIAL while an invoice-email fault remains, which
   the retry fence then refuses as a payment repair. The modification note
   repair reads its plan's allocation links under the claim, allocates the
   invoices still unlinked, and closes its row SUCCEEDED with the allocation
   fault cleared; before #4259 it had no claim and left a repaired row PARTIAL,
   which one retry now closes with no Xero call. The booking repair tool reads
   that row first for an edit's note as for a clearing note, through one
   dispatcher (`readOwnNoteRowState`, `dispatchOwnNoteRow`, #4757): it offers
   the PARTIAL row's retry, reports a RUNNING one with no action, and never
   queues a fresh allocation beside either. It reads the admissible ALLOCATE
   rows in the arm's scope - the whole booking's for a clearing note, the
   note's own for an edit's note. One still PENDING, RUNNING or
   WAITING_PAYMENT is reported blocked and nothing is offered. Otherwise each
   row is the note's own attempt or another: own when it names this note and
   a planned invoice AND amount, Xero's allocation key. The note's retry
   claims no allocation row up front, so each allocation it makes creates its
   own row and a refused one leaves that row FAILED; the retry covers it: it
   skips a target already linked and links
   with the note's role, so own attempts never stand in its way. Before
   #4757 the tool could offer such a row its generic retry, which links as
   `CREDIT_NOTE_ALLOCATION`, without the note's role. Since #4767 one
   predicate (`linkAllocatesClearingTarget`) decides for the retry, the
   PARTIAL check and the dispatcher alike: a link with the note's role for
   the same note and invoice, or a role-less one for the same note, invoice
   AND amount - Xero's key, so the retry never sends that allocation again.
   A role-less link for another note, invoice or amount, or with no amount
   recorded (no writer of that role omits it), is not the allocation, so the
   retry sends it and a refusal leaves the row PARTIAL, visible. The retry
   only reads such a link; it never re-roles it. So a retry can close a note
   whose allocation only a role-less link records, until the inbound mirror
   writes the note's own. Since #4786 the kept settle's correction count and,
   by the payment's invoice, the refunded-total recount count it too, and the
   hold under-clear audit, which read any role before, now reads only these
   two. All three read one rule built on that predicate
   (`distinctClearingAllocations`): per note and invoice, the newest link with
   the note's role, else the newest role-less one with its amount; the audit
   and the recount, which sum amounts, first drop any link without a positive
   amount, so it never hides an older one that has one. The mirror writes one
   own-role link per note and invoice carrying the note's applications to it
   summed, beside the builder's per-allocation link and any role-less piece,
   so adding them would count an allocation twice, and a generic retry's
   role-less link can replay an older single allocation after that sum, so it
   never displaces an own-role link. A reader can still differ from Xero.
   Before the mirror writes, a note applied to one invoice in two parts counts
   one part: the audit reports an under-clear that is not there, and the
   recount a refunded total too low, which leaves more refund headroom. A note
   whose allocation is removed in Xero keeps counting while its link stays
   active: the audit misses an under-clear, and the recount holds a refunded
   total too high. A role-less link with no amount, or any other role, counts
   nothing. Found by invoice, a role-less link is
   read only off the note's own anchor (`CLEARING_ALLOCATION_LINK_WHERE`): a
   payment's role-less links mirror its refund and account notes, which its
   direct total counts. Another unresolved row -
   another note, invoice or amount, such as the old tool's evidence-sized
   allocation - is a second key, so it is answered first, from the match the
   dispatcher returns: retried or reported blocked. A row resolved in Xero is answered first,
   reported done (`INV-INT-025`), only when it names this note; one naming
   another note (an applied-credit or other note's allocation on the same
   booking, fixed by hand) is that note's concern, and would otherwise hold
   the retry back for good. For an
   edit's note that is what the arm did before #4757; for a clearing note it
   is deliberately new - before, its retry was offered beside any row. An own
   attempt resolved by hand has no link, so the retry would allocate it again:
   with every other planned invoice linked it is reported done, otherwise a
   person is asked to allocate the invoices left, which the finding lists,
   and nothing is offered. While a retry runs on the note's row, no allocation
   row's retry is offered beside it. A PARTIAL row the retry refuses is
   reported blocked with the refusal reason and the planned invoices left,
   and nothing is offered, for both arms: until #4762 a clearing note's fell
   through to its arm's own allocation path, which could queue the whole note
   against the primary invoice beside a spread plan. It is read as the retry
   is: an allocation row in flight beside it is reported instead, another
   row (not its own attempt, by the same rule) is answered first, and own
   attempts resolved by hand count as done - with nothing left, the note is
   reported done. With no readable plan (a redacted one) no row is its own
   attempt, so a row resolved by hand never answers for the whole note, and
   the invoices left are reported unknown (null). A PARTIAL row an officer
   resolved in Xero is reported done (`INV-INT-025`) for both arms, naming
   the note, with no action. It is answered ahead of the in-flight,
   others-first and by-hand reads, which only decide whether the retry may
   be offered and so cannot change an answer that offers nothing. An
   allocation row beside it, live or failed, is reported alongside, blocked
   and never retried (#3635 review F8); until #4763 that row was all either
   arm reported. A throw gives the row back
   PARTIAL with its payload and the run's error, guarded on the claim, never
   FAILED, whose error payload would replace what the repair reads.

   The claim stamps `lastErrorCode = PARTIAL_REPAIR_RUNNING`
   (`XERO_PARTIAL_REPAIR_RUNNING_CODE`). If the process dies mid-repair, the
   row is stuck RUNNING with that code, and Mark failed or Reset stale running
   (`writeStaleRunningXeroOperationReset`) returns it to PARTIAL, payload kept,
   rather than FAILED. A FAILED Payment invoice row would go down the invoice
   replay, which finds the invoice already linked, closes the row and records
   no payment. Every completion a claimed repair writes, including the refund
   settlement leg's, is guarded on the claim (`completeXeroSyncOperation`'s
   `retryClaim`), so a repair finishing after an operator's Mark failed
   writes nothing over it; that completion also clears the marker code. An
   invoice repair left PARTIAL by an email fault says so in `lastErrorMessage`
   and raises no repeated-failure alert. The FAILED refund-note repair claims
   its row too (FAILED mode), stamping `REFUND_NOTE_REPAIR_RUNNING`
   (`XERO_REFUND_NOTE_REPAIR_RUNNING_CODE`, #4356); a stale reset returns it
   to FAILED. Either refund-note repair makes its note the payment's refund
   note (`Payment.xeroRefundCreditNoteId`) only inside its completion, after
   the claim wins (#4279): the completion takes the Payment row first, then
   the claim, re-checks under that row that the note is neither per-refund nor
   recorded VOIDED or DELETED, writes the pointer, then the links
   (`completeUnderPaymentRows`, the create's record order). A repair
   whose claim a stale reset took writes no pointer and no link, so a void that
   landed meanwhile is never undone by it; before #4279 its own earlier
   pointer write could leave the payment naming the voided note. A completion
   that fails after the refund payment was sent (the Payment row not got in
   time) still records the payment's manifest, and the next retry reads the
   payment back as already settled and closes on it with no second payment.
   While either marker is on the claim, no other caller's outcome
   but SUCCEEDED lands on the row (`INV-INT-029`). And since #4373 no outcome
   at all lands on a RUNNING row another claim stamped: every complete and
   fail carries the claim (`startedAt`) it was made under, so a stale-reset
   or failed attempt's late outcome never lands on the retry's claim. Since
   #4673 and #4686 a FAILED, CANCELLED or PARTIAL outcome lands only on its own
   claim's RUNNING or FAILED row (a PARTIAL also on its own PARTIAL), so a
   stalled attempt's late outcome never undoes an officer's in-place Retry
   (PENDING) or a withdrawal. A late PARTIAL so refused made a Xero object no
   row records: it is not linked, since the queued run's same keyed call
   normally answers with it and records it, and a link would answer that
   run's own checks (a credit note's counts toward refund coverage). It is
   warned, given one audit row per refused delivery
   (`xero.operation.late_partial_not_recorded`, `xero`,
   `xero-late-partial-trace.ts`) and alerted once per object (the
   `XERO_SUCCESS_AFTER_RESOLUTION` alert, key
   `xero-success-after-resolution:<operation id>:<object id>`); both name what
   the attempt did not finish (`partialFaultSummary`: its payment, refund
   payment, refund payment, allocation or email error, or a stray subscription
   invoice to void, each redacted on its own), since the queued run may not
   redo it. The trace's re-read, audit, alert skeleton is the late credit
   notes' own (`traceLateXeroObject`, `INV-SSOT`). A part-success naming an
   unfinished step is traced even when a SUCCEEDED row already records its
   object (the queued run closed on it first) or a later claim holds the row
   RUNNING (its links still recorded, review F1, and the alert says so): that
   run may not have redone the step - a bound group invoice is not emailed
   again, while a subscription run emails one not yet sent - so the alert and
   audit row tell officers to check in Xero whether it is done before doing it
   by hand. A PARTIAL row on the same object ends the trace: its own outcome
   shows the step. Only a PARTIAL is handed over; a full success left nothing
   unfinished (PR #4708 rounds 2-3). A queued group invoice
   whose settlement already points at an invoice raises nothing and closes its
   claimed row SUCCEEDED on that invoice (#4710), never left RUNNING. Mark non-replayable writes only onto a FAILED or
   PARTIAL row, so a retry that claimed it after the officer's read gets the
   409 "a retry is running", and a supplementary invoice also queued or being
   sent on another row under its key gets a 409 too (ALP-1119); a queued retry of a row marked not replayable is
   closed as skipped. Rows repaired before this release stay partly
   completed; retry them once and they close.

   Before it pays, the invoice repair looks for the payment link an earlier run
   recorded (`createXeroPaymentForInvoice` writes it, role `INVOICE_PAYMENT` or
   `SUPPLEMENTARY_INVOICE_PAYMENT`, metadata `invoiceId`). The inbound sync
   links every payment Xero reports on the invoice, a hand, part or DELETED one
   included, so a link counts only when it is live money
   (`isRecordedBookingInvoicePayment`) at exactly the repair's amount
   (`recordedRepairPayment`); any other link leaves the repair to pay under its
   idempotency key. A counted link closes the row on that payment, its own id
   and amount, and calls Xero for nothing, so a run that
   died after its payment never pays twice, whatever Xero still remembers of
   the idempotency key. A repair whose completion lost its claim (an operator
   reset the row while it ran) logs a warning and says "Retry it once to close
   it", never "Repaired". If Xero refuses a repair's payment as an
   overpayment, the money is already there: resolve the row in Xero. During a
   blue/green deploy overlap, the old version's stale reset sends a stuck
   repair to FAILED, and that row then needs Resolve in Xero or a by-hand
   check of the payment.

   **How an invoice payment link stores its amount (#5749).** A booking
   invoice's first run and its replay, a supplementary invoice, this repair,
   and the inbound invoice, payment and credit-note syncs all build a payment
   link's metadata in `xero-payment-link-metadata.ts`: `invoiceId` and
   `amountCents` in integer cents, plus what the inbound syncs keep
   (`creditNoteId`, `date`, `paymentType`, `status`). None writes `amount`.
   There is one builder per unit the caller holds. The outbound writers hold
   cents and call `invoicePaymentLinkMetadata`. The inbound syncs hold Xero's
   dollars and call `invoicePaymentLinkMetadataFromXero`, which takes Xero's
   payment and converts inside (`providerAmountToCents`), so an inbound sync
   never passes an amount and cannot store dollars where cents are wanted.
   That covers every writer of an `INVOICE_PAYMENT` or
   `SUPPLEMENTARY_INVOICE_PAYMENT` link, the two roles whose amount is read,
   and every link the inbound syncs write: the payment sync replaces the
   metadata of a payment link of any role it finds, keeping the role, and the
   credit-note sync writes `REFUND_PAYMENT` links. The cents builder
   refuses an amount that is not whole cents; the supplementary invoice, whose
   link is built after its payment is sent, refuses such a net before it
   sends anything. A link
   stored before #5749 carries Xero's dollars as `amount`. There is no
   backfill: it keeps that shape until an inbound sync next rewrites it, so
   both readers of the amount (`recordedRepairPayment` and the settled-cash
   audit, `ib-settled-cash-audit.ts`) go through `readPaymentLinkAmountCents`,
   which reads `amountCents` first and the older `amount` otherwise. This is
   the stored shape only: what is sent to Xero, and the amount of every
   payment sent, are unchanged. After a
   rollback to a release before #5749, that release's audit lists a receipt
   whose link was stored in cents as not judged until its inbound sync
   rewrites the link; its repair check reads `amountCents` and is unaffected.
   Nothing reads a `REFUND_PAYMENT` link's amount, so that role is unaffected
   by a rollback.

   **Stuck RUNNING rows.** A row RUNNING longer than
   `STALE_RUNNING_XERO_OPERATION_MINUTES` (15) is stale (`xero-stale-operations.ts`).
   `isStaleRunningXeroOperation` takes the row and checks RUNNING itself,
   because completing a row never clears its `startedAt`; the list route, the
   booking page, the resolve refusal and Mark failed all read it.
   The operations list flags it (`staleRunning`) and the panel offers a per-row
   **Mark failed** (`POST /api/admin/xero/operations/[id]/mark-failed`,
   finance:edit, reason required, audited `xero.operation.marked_failed` in
   category `xero`). The gate is plain staleness, not "stale and carrying an
   earlier error": a row whose worker died on its first attempt is stuck the
   same way and needs the same remedy. The write is
   `markStaleRunningXeroOperationFailed`, guarded on the claim it read, and it
   keeps any earlier error in the new message. When that error is itself an
   earlier stale reset, only the cause inside it is carried, so repeated cycles
   never nest the prefix. It and the bulk **Reset stale running** share one
   write, `writeStaleRunningXeroOperationReset`, which stamps
   `ORPHANED_STALE_RUNNING` and leaves the response payload and Xero object
   identity alone. Mark failed, the bulk reset and mark non-replayable each
   write their audit row inside the state change's transaction, so a failed
   audit rolls the change back instead of leaving an unattributed override.
   (Resolve cannot: its fence needs the mark committed and visible to the drain
   before it checks for an overlapping retry.) Once FAILED, the ordinary
   Retry / Requeue applies.
4. **Inbound event retry** — FAILED `XeroInboundEvent` rows are re-swept after
   `XERO_INBOUND_FAILED_RETRY_BACKOFF_MS`; rows left PROCESSING past
   `WEBHOOK_PROCESSING_LEASE_MINUTES` are reset to RECEIVED by the worker,
   with their `xero` dedup row cleared, in one guarded write
   (`xero-inbound/stale-event-takeover.ts`, `INV-INT-039`). A Replay takes one
   over at once through the same helper.

### Stripe payments the app did not create (#4532)

Not every succeeded Stripe payment is the app's. A Payment Link, a Checkout page
or a dashboard charge on the club's account reaches `payment_intent.succeeded`
with none of the app's metadata, so `handlePaymentIntentSucceeded`
(`stripe-webhook-service.ts`) never routes it to a booking and **nothing is
queued to the outbox**. Since #4532 it is not dropped: the first branch,
an intent `appPaymentIntentRoute(metadata)` does not route, hands it to
`recordUnrecognisedStripePayment` (`unrecognised-stripe-payment.ts`), which
writes one `UnrecognisedStripePayment` row (unique on the PaymentIntent id) and
raises one unmuteable `admin-unrecognised-stripe-payment` alert, claimed once
ever; the event completes. The treasurer codes the money against the Stripe
clearing account by hand. Posting a mapped Payment Link to Xero automatically is
#4532's part 2 and is not built. `INV-INT-032`.

The app's own intent can fall through too: one carrying a `bookingId` that no
PRIMARY payment transaction names (for example, a saved-card charge whose lost
answer cannot be adopted). Since #4624 that branch writes the same row with
`reason` `APP_INTENT_NO_TRANSACTION` or `APP_INTENT_NOT_PRIMARY` and the booking
id, and raises `admin-unmatched-app-stripe-payment` under the same once-ever
key. Nothing is queued to the outbox and the booking is not settled: the money
is the booking's, matched or refunded by a person. `INV-INT-033`.

### Spend Money, Receive Money and bank transfers (#4997)

Spend Money, Receive Money and bank transfers go through one wrapper,
`xero-bank-transactions.ts` (`INV-SSOT-001`): `createXeroSpendReceive` (a
SPEND or RECEIVE bank transaction), `createXeroBankTransfer`, and
`findXeroSpendReceiveByReference` / `findXeroBankTransfersByReference`
(deleted transfers included), which match an exact reference and nothing
else, never an amount or a date. A reference must pass `xero-where.ts`, the
one rule for a value searched for exactly: a blank value, a space at either
end, a quote, a backslash or a control character is refused before Xero is
asked, and a refused lookup fails rather than reading as "none found". The
entrance-fee and subscription invoice lookups, the credit correction's
invoice lookup, the hand-made refund note's number and the own-money receipt
search build their filters with the same rule. A Spend or Receive Money takes
the club's tax rendering (resolved through `xero-tax-anchors.ts`) and each line's
tax category: its line-amount basis and each line's tax type come from
`xero-tax-rendering.ts`, so an unregistered club's document is `NoTax` with
no line tax, and a registered club's line carries the tax the caller passes
as Xero's explicit `TaxAmount`. Every create is sent through `callXeroApi`
under the caller's idempotency key; the wrapper picks no date, key, account
or tax code. A create Xero refused for a locked period becomes
`XeroPeriodLockedRefusal` only when the refusal of that request is certain: a
400 validation refusal in Xero's lock wording, with no earlier try in the same
call unanswered (`isDefiniteXeroPeriodLockRefusal`). Anything less certain is
rethrown as Xero gave it, so the caller retries under the same key and date.
A 400 on a create proves nothing about earlier requests under the same key:
past Xero's key window a resent key is a new request, and Xero's answer to a
key reused with a different body is itself a 400 while the first request may
have created the document. So a caller looks the document up by reference
before re-dating or treating a create as refused after an earlier
unanswered attempt. It needs the `accounting.banktransactions` scope, which
the app requests since #4997; a connection made before needs a reconnect.

Xero's behaviour here is expected, not recorded: the scope's coverage, the
lock refusal's wording, the reused-key answer and the lookups' filtering are
unconfirmed until the owner's sandbox capture (`docs/TESTING.md`).

Its first caller is the Stripe fee and payout poster (below). The Receive
Money for mapped Stripe payments the app did not create (#4621) will be the
next; neither writes a second wrapper. The member's-own-money receipt (#5527, a
receive-overpayment bank transaction) is created and checked in
`xero-own-money-overpayment.ts` and reads Xero through this module:
`findXeroBankTransactionsByReference` returns every bank transaction Xero
lists for the reference, with none left out for its type, status or
reference, and `readXeroBankTransactionById` reads one by id. The receipt
checks each itself. `findXeroSpendReceiveByReference` is the same query, kept
to Spend and Receive Money with exactly the reference asked for.

### Stripe fees and payouts (#4997)

The interim poster after Ledger M8 (owner decision, 11 Nov 2026, on #4520)
sends what Stripe keeps and pays out, read from M8's evidence
(`StripeBalanceTransactionEvidence`, `StripePayout`), so the treasurer stops
typing it in and Stripe clearing in Xero comes back down. `INV-INT-053`.

- **Switch.** `StripeXeroPostingSettings`: the club date `postFrom` (the
  cutover from hand entry, and the switch: no date, nothing is queued) and the
  Stripe supplier contact. Off with no row. Nothing dated before `postFrom` posts, so a history
  back-fill (M9) never does.
- **Release.** `STRIPE_XERO_SANDBOX_CAPTURE` (`stripe-xero-posting-release.ts`)
  is `null` until the pull request that commits the owner's recorded Xero
  sandbox capture sets it to that file's `reviewedIn` and `capturedOn`
  (`provider-contracts.test.ts` fails a value the recorded file does not
  back). While it is `null`, `readStripeXeroPostingSwitch` answers off
  whatever is stored, so neither the enqueue pass nor the handler posts, and
  the save refuses a start date. The lock was this lane's choice, to keep
  unrecorded provider behaviour from posting to a club's books.
- **Settings.** The **Stripe fees and payouts** card on Finance → Xero
  (`stripe-postings-card.tsx`, `api/admin/xero/stripe-postings`: finance view
  to read and preview, finance edit to save) is the only writer, through
  `saveStripeXeroPostingSettings` (`stripe-xero-posting-settings.ts`). A new
  or changed start date is saved only when, in this order: posting is
  released; nothing blocks it (Xero connected with the bank-transactions
  scope, every prerequisite set, each mapped account still in the chart as
  the right kind, the contact active, Xero's tax settings agreeing, a
  finished evidence sweep, the date no earlier than the oldest stored Stripe
  record, a readable lock date); the confirmation is ticked; and the preview's
  digest, recomputed at save, is the one the treasurer read (else 409).
  Clearing the date, or changing the contact while it is clear, needs none of
  that. Every save names the settings its screen read and answers 409 over
  any others, so a card left open cannot switch off what someone else has
  since switched on. Each save writes a `STRIPE_XERO_POSTING_SETTINGS_SAVED` audit row in
  the same serializable transaction, which re-reads the row and refuses a
  save another one overtook. The three account mappings stay on Xero Setup.
  The route takes only a GUID as the contact id, since the id becomes part of
  a Xero address, and a Xero answer about any other contact reads as the
  contact missing.
- **Preview.** `previewStripeXeroPostings` counts what the enqueue pass would
  claim from a date, through the same reader
  (`readEligibleStripeXeroFacts`, `stripe-xero-posting-eligibility.ts`) and
  the same two date rules (`planStripeFeeDocument`, `planStripePayoutSend`):
  fees, payouts and returns with totals and date range, Xero's lock date, the
  fees that would be re-dated and the payouts that would be held. It reads at
  most 2,000 facts and says when the counts are a floor. It writes nothing.
- **Documents.** Each fee is one Spend Money from `stripeBankAccount`,
  coded to `stripeFees` (a fee Stripe gave back is Receive Money). Each paid
  automatic payout is one transfer of the whole payout from
  `stripeBankAccount` to `memberReceiptsBankAccount` (Stripe Payouts Bank
  Account), dated Stripe's arrival date; Xero's clearing account holds all
  the Stripe money, so the transfer is whole whatever the journal's R17
  carries. A payout the bank returned after the app's transfer gets one
  opposite transfer; none for a payout never sent or resolved in Xero.
- **Queue.** The payments cron's `stripe-xero-postings` task, after M8's
  sweep, inserts one `StripeXeroPosting` row (unique on kind and Stripe id)
  and its outbox operation per fact, in one short transaction. It queues no
  fee while `stripeBankAccount`, `stripeFees`, the Stripe contact, or a tax
  category a fee from the start date needs (Exempt; Sales tax on expenses
  under input GST) is unset, and no payout or return while
  `stripeBankAccount` or `memberReceiptsBankAccount` is; those facts wait for
  the first pass after it is set. While 200 fee operations are `PENDING` it
  queues no fee, and while 200 transfer operations are it queues no transfer,
  so a far-back start date cannot crowd other invoices out of the outbox and
  fees held at send never block a payout. Each pass queues payouts and
  returns before fees, so a catch-up of old fees cannot take a pass's 200
  places while a payout waits. Queue types
  `STRIPE_FEE_POSTING`, `STRIPE_PAYOUT_TRANSFER` and
  `STRIPE_PAYOUT_RETURN_TRANSFER`, anchored on the posting record
  (`localModel` `StripeXeroPosting`); the payload names only the queue type
  and the date a run sent under, never a Stripe id (`INV-INT-026`).
- **Keys and reference.** One correlation key per fact
  (`stripe-fee:<txn>:v1`, `stripe-payout:<po>:v1`,
  `stripe-payout-return:<po>:<txn>:v1`); the Xero key adds `:<document date>`
  and a short hash of the body's accounts, contact, tax and amount, so a remap
  after a refusal is a new request.
  The reference is `<Stripe id> <Stripe date>`, the same on a re-dated fee.
  Before any create, and before a payout's lock check, the handler looks the
  reference up and adopts a single live match whose accounts, amount and (for
  a fee) tax agree; a deleted, duplicated or
  different match stops the operation as `XERO_REFERENCE_CONFLICT`.
- **Locked periods.** A fee on or before Xero's effective lock is dated the
  first open day and says so on its line ("Stripe fee, re-dated after Xero
  lock, Stripe date YYYY-MM-DD"). After a definite lock refusal it re-reads
  the lock past the five-minute cache and re-dates under the new key, at most
  three times, else `XERO_PERIOD_LOCK_UNEXPLAINED`; a timeout re-sends the
  same date and key. A payout or return on or before the lock (read past the
  cache every run) is not sent and fails `XERO_PERIOD_LOCKED`; a Xero lock
  refusal gives the same. Retry re-reads the lock and the payout. While
  posting is off it sends nothing new: with an earlier send on record it
  looks the reference up and adopts a match, and otherwise it cancels as
  `POSTING_SWITCHED_OFF`, so the health line, the report and the stored hold
  message (one wording, `stripe-xero-posting-payload.ts`) say to enter only a
  cancelled one by hand. Resolve in Xero closes it, with the hand entry's
  date and amount in the reason.
- **Tax.** Registration and M8's fee-tax treatment are read on the Stripe
  date. Input GST claimed (the fee's R16 input-GST cents when the journal
  holds it, else Stripe's `tax` components under `INPUT_GST`) is Sales tax on
  expenses with that tax; anything else is Exempt with none; an unregistered
  date is NoTax.
- **Cancelled.** Switched off before sending: `POSTING_SWITCHED_OFF`; switching
  on again never re-sends it (issue #4997, section 5), so the treasurer enters
  it by hand. A fee or payout dated before a start date moved past it:
  `BEFORE_POSTING_START_DATE`. A payout Stripe failed before its transfer:
  `PAYOUT_FAILED_BEFORE_SEND`. With no earlier send these cancel without a
  Xero call. After an earlier send whose answer was lost, the handler looks
  the reference up first: a match is adopted as `SUCCEEDED` (so a returned
  payout still gets its return), and only "Xero holds nothing" cancels.
- **Record.** The `XeroObjectLink` (roles `STRIPE_FEE_SPEND_MONEY`,
  `STRIPE_FEE_RECEIVE_MONEY`, `STRIPE_PAYOUT_TRANSFER`,
  `STRIPE_PAYOUT_RETURN_TRANSFER`) freezes the Stripe and document dates,
  the re-date and its lock date, accounts, tax and the payload hash. A fee
  adopted from Xero (`adopted`, and `adoptedAfterCancel` when posting was
  switched off or its start moved) sent nothing, so it records no expense
  account or tax type (those two fields are unset, never null) and a null
  payload hash; an adopted payout transfer also records a null hash. Ledger
  M13 adopts these documents by the link and the Stripe id, never by date.

- **Health.** `checkXero` is an error, while posting is on, for an unset
  prerequisite or a connection without the bank-transactions scope and,
  whatever the switch says, for a payout or return held for a locked period
  (`isStripeXeroHeldForLock`, the report's rule too) and any other failed
  posting (`readStripeXeroPostingHealth`). A posting resolved in Xero is not
  counted.
- **Report.** The clearing report's `xero` block
  (`stripe-clearing-report-xero.ts`) gives each fee, payout and return in the
  range one state from its posting record, operation and link, and lists the
  fees re-dated past a lock and the payouts held for one
  ([`MAINTENANCE.md`](../MAINTENANCE.md#report-the-stripe-clearing-account-m8-5069)).

Proven on the Stripe and Xero fakes only until the owner's sandbox capture
(`docs/TESTING.md`); posting stays locked until that capture is recorded.

## Flow 2 — Inbound reconciliation (webhooks + incremental cursors)

An edit's credit note can reach Xero before the treasurer sends its refund
(#4315, `INV-PAY-117`). The refunded-total readers exclude the edit's own note
while its matching `editRefundHandBackOccurrenceKey` task is OPEN or DISMISSED.
Once COMPLETED, its note counts normally; the completion already recorded the
cash. The rule lives in `noCashModificationNoteIds`, shared by the current-note
sync and later recounts. A no-cash note retains its matched payment with zero
contribution, so resync also corrects totals inflated by an older worker.
Separately scoped review notes and legacy edits with
no matching hand-back keep their existing treatment. The cancellation's card
branch explicitly queues `refundMethod: "card"`, so its note's wording and
settlement method survive a worker or retry without inferring them from the
payment source. Current cancellation policy forces a member's bank-transfer
payment to account credit (`cancelRefundDisposition`); #4315 changes no policy.

Xero pushes CONTACT, INVOICE, and CREDITNOTE events (the credit-note
category has no underscore); the webhook stores each signed event as sent and
returns fast. A category this app does not reconcile is logged and left
processed, so it is visible without being retried forever. Reconciliation
happens in a bounded worker kicked after the response and swept by cron. The
kick shares the cron's `xero-inbound-reconcile` run claim
(`runXeroWebhookInboundKick`, #4922); while another sync holds it, the kick
applies stored events only and leaves the cursor reconciliations to the holder.

**A voided refund note (#4091, `INV-ADDPAY-041`).** A credit-note void
deactivates a payment's refund-note mirror whatever the payment: a card
payment's per-delta note, a per-refund note, or a bank-transfer payment's one
canonical note, whose mirror used to stay active. The void retires no sibling.
The same link write moves `Payment.xeroRefundCreditNoteId` to the newest other
live note that may be canonical (never a per-refund note, #3880), or clears it,
as the #2901 repair apply does, so the nightly missing-link report never sees a
pointer to an inactive mirror (#4046). A refund left with no live note shows no
drift in that report, by design; on a bank transfer the nightly follow-up
handles it (#4162, below). A mirror voided
before #4091 (still active, its pointer naming it) is healed by the nightly
`link-cleanup` through this same write (#4161). A later event for the voided
note — a redelivery, the retry of an event that failed after this write, or a
replay from Inbound Events — still recounts the payment's refunded total: the
reconcile resolves a cancelled note to every payment whose inactive mirror
records the void (`findPaymentIdsWithCancelledRefundNoteMirror`, #4291), read
after the event's own link writes so a concurrent void committed meanwhile is
seen. An audit row (source `xero-inbound-credit-note-voided-mirror-recount`)
names each payment only that lookup found. That is for the recount only, so the mirror stays off and the pointer released; a
mirror retired while its note was live, or a read of the note as live, resolves
nothing.

A refund-note link whose note the connected Xero organisation does not hold
(a note raised in another organisation before a reconnect) is never retired
automatically (#5233, owner decision 18 Nov 2026). **Sync from Xero now** on
the booking lists it instead of failing (an invoice Xero cannot find is named
and passed over, so the list still appears), and an operator with Finance edit
access retires it from there after a fresh sign-in and ticking that the named,
connected organisation is the club's (`retireRefundNoteXeroCannotFind`,
`src/lib/xero-refund-note-not-found.ts`). The retirement refuses unless the
connection's tenant still matches the one confirmed and one more live read of
the note answers not found. It then records a DELETED reading through the
inbound sync's own path: the note's links chosen by the void's own rule
(`creditNoteReadingLinks`: its active links, a payment whose pointer alone
names it, modification links recovered from outbound operations; not
account-credit ones, #4347), written by `writeCreditNoteLinks`, then
`recountAfterCreditNoteReading`, which `reconcileXeroCreditNote` also calls, so
allocations are turned off, pointers released and every payment recounted
exactly as after a void. A refund request's note
(`REFUND_REQUEST_CREDIT_NOTE`) recounts no payment, as its void does not. Every
link it writes carries `retiredNotFoundInXero`, which the #4162 follow-up reads
to word its audit ("retired", not "voided"). A later live reading cannot
revive the refund-note link (`judgeRefundNoteWrite`) or a marked modification
link (`keepRetiredModificationNote`): only the explicit Undo below can lift
the retirement. A later sync lists it with Undo retirement, or Finish recount
if still owed (`INV-PAY-172`). The closing retirement recount is guarded on
its marker still standing, so it cannot re-retire a link Undo restored.

**Undo a mistaken retirement (#5678, `INV-PAY-189`).** Finance edit, fresh
sign-in, the confirmed organisation and a reason gate
`POST /api/admin/xero/refund-notes/undo-retirement`. The server resolves the
note from `{ taskId }` or `{ linkId }`; no client-supplied note is trusted.
`undoRefundNoteRetirement` reads it live outside transactions, pinned to that
organisation, through the same contact, currency, amount and allocation checks
as `verifyHandMadeRefundNote`. Require AUTHORISED or PAID and ACCRECCREDIT.
Refuse never-retired, already-undone, missing, voided or replaced notes and
replacement creates that could still mint; a dismissed follow-up must first
return to the queue. Refuse while the open hand-backs, with the note, would pass
what was paid. Where the records do not hold the note's refund beside the others,
refuse too while a hand-back raised, or put back on the queue, since the retirement is open (always for a
refund request's note; never a booking edit's or a later transfer's own), or while
another note's follow-up may be for the same refund. An unfinished retirement recount does not prevent Undo.

Undo completes open follow-ups in id order through `resolveManualRefundTask`
with internal answer `retirement-undone` (never a public answer schema value).
Each transaction takes `lock(1)`, then its Payment row, then links: the refund
allocation, `BANK_REFUND` line, total, closure and restored note commit together.
A guarded link claim requires `retiredNotFoundInXero` and stored DELETED;
`upsertXeroObjectLink` writes the live reading after removing the retirement
and void-answer markers. Multiple picks are completed in turn; the last
restores their shared link with no single `handBackTaskId`, and each earlier one
reopens the retired note for picking (`reopenRetiredNoteForPicks`). Each completed
follow-up frees its key as `<key>#undone:<taskId>`, so another retirement can
ask again. The cash reader still counts these completed items while their
shared note is live.

Remaining marked links use one transaction: `lock(1)`, Payment rows in sorted
id order, re-read and replacement checks, then guarded claims and the link
funnel. No lodge or member key is added. The transaction that lifts the markers
also writes the audit row, one a booking, and leaves `retirementUndone.recountOwed` on each link,
cleared once the recount finishes. A partial undo can be finished by retrying
from any payment of the note, the recount alone included. After any committed change, `reconcileHandMadeNoteAfterRecording`
recounts through the inbound sync's path, including payments of the note's
previously active allocations; a late real void wins normally. A failed closing
check tells the officer to use Sync from Xero now. No money moves and no Xero
note is created. Card cash stays refunded and regains note cover; account-credit
notes are excluded. Audit action `xero.refund_note.retirement_undone` records
the restored records in their own transaction, then each attempt with actor,
time, reason, organisation, figures and closed items. See the
[locking declaration](../CONCURRENCY_AND_LOCKING.md#undoing-a-refund-note-retirement-5678)
and [operator recovery procedure](../MAINTENANCE.md#find-refund-notes-xero-voided-that-the-app-still-counts-4336).

A link write that names no Xero status (a retry recording the note as its
cover, the enqueue's existing-note branch, a repair) can race the void: it
read the note as live, and the void commits before its write. Every
refund-note link write first reserves its natural key as an inactive row
without changing any existing row, then locks it in the same transaction and
re-reads it (`keepStoredRefundNoteVoid`). Concurrent
first insertions wait on the unique key before this read; the reservation
rolls back with the write. A void that committed while it waited is kept. The
mirror stays inactive, the status and incoming metadata merge over its stored
figures and provenance, and no sibling is retired. A pointer the retry wrote
back at the note is released if its Payment row is available without waiting
(`FOR NO KEY UPDATE SKIP LOCKED`). A busy Payment defers only pointer cleanup
to the nightly #4161 heal, so a Payment-first enqueue waiting for this same
link cannot deadlock the retry (#4223). Lock order: [Refund-note
link writes racing a void](../CONCURRENCY_AND_LOCKING.md#refund-note-link-writes-racing-a-void-4195-4223).

**An older live reading never revives a void (#4288, owner decision 24 Oct
2026).** Xero's contract: a VOIDED or DELETED credit note is terminal. It is
never live again, and re-crediting always raises a new note, so no officer
override revives one. Three writers record a status they read from Xero outside
any transaction: the inbound reconcile, the Stripe status recorder
(`recordStripeRefundNoteLinkStatuses`) and the hand-made note answer. A reading
taken before a void can therefore be written after it. Each records the note's
`UpdatedDateUTC` beside the status (`providerUpdatedAt`, through the one builder
`xeroCreditNoteSnapshotMetadata`; `refund-note-snapshot-stamp-census.test.ts`
fails a writer that names a status any other way). The same locked re-read
orders the two writes (`judgeRefundNoteWrite`):

- a live status never overwrites a stored VOIDED/DELETED, whatever either
  timestamp says. With no timestamp on either side (legacy rows, status-less
  writers) this is the decision's fallback; with both, it is the contract above;
- a VOIDED/DELETED reading is always applied;
- between two live readings, one whose `UpdatedDateUTC` is older than the stored
  one's keeps the stored status, stamp and figures; the canonical rule (active
  flag, sibling retirement) still applies. Equal
  timestamps are one snapshot and apply, as does a write when either side has no
  timestamp.

A kept void stays inactive and retires no sibling. A pointer naming it is
released without waiting on Payment, as for a status-less write, and the inbound
pointer gate refuses the note. A hand-made answer whose note was voided
meanwhile is refused (409), and its completion rolls back.

**Voids an older reading already erased (#4336).** #4288 stops new cases; it
cannot see a mirror an older live reading revived before it, because the void
is gone from the local row. The webhook path (#4046, #4091) records a void only
when Xero sends an event for it, and the nightly #4161 heal only acts on a link
whose recorded status already says VOIDED or DELETED. Neither revisits a note
whose recorded status went back to live. The #4370 recount takes off card
refunds Stripe failed later, a different drift. So the owner-run, read-only
`pnpm run xero:revived-refund-note-report` (`xero-revived-refund-note-report.ts`,
reader in `xero-revived-refund-note-reader.ts`) asks Xero about the note on
every active link in both refund-note roles, through the same link definition,
status predicate and contribution helper as the rest of this section, and lists
each one Xero reports cancelled. It changes no booking, payment, credit, link
or Xero record, and its reads never arm the in-process outage pause. A link
the app already records cancelled is counted apart and needs no action: the
app already treats it as cancelled, and on the payment's own role the #4161
heal also retires the link. Each listed note is corrected by a booking's
**Sync from Xero now**, whose fresh VOIDED reading the rule above always
applies. Runbook:
[MAINTENANCE.md](../MAINTENANCE.md#find-refund-notes-xero-voided-that-the-app-still-counts-4336).

The inbound reconcile then acts on each payment's note as that payment's own
refund-note row holds it when it acts (`readRefundNoteRowsByPayment`), never on
the raw reading or on a verdict remembered from its own link write. Its recount
reads the row after the payment rows: an inactive or VOIDED/DELETED row counts
nothing, a live one counts its own figures. So a total that a void lowered is
not raised back by a reconcile still holding an older live reading, even one
whose link write landed before the void's. Before #4288 it was, on a bank
transfer and on a card payment alike: `INV-ADDPAY-021` lets an inbound recount
raise a card ledger, never lower it. A void's link write changes no Payment
column the claim compares, except a pointer naming the note, so the recount's
claim alone cannot see it. For a payment holding the note's own refund-note
row, the recount therefore decides in one short transaction, on a 10s/30s
budget because the nightly follow-up holds the Payment row for up to 30s. It
takes the Payment row lock, then re-reads that row by the same rule it counted
it. If the row no longer counts (voided or deactivated
since), it writes nothing and recounts once more; otherwise it takes the
as-read claim there. An unchanged verdict also checks the payment as read, so a
recount that waited on the lock sees the write it waited for.

Every outcome is then some serial order of the recount and the void. Stated
limit: a void that commits after the locked re-read is the order "the recount,
then the void, then the void's own recount". On a bank transfer that last recount
lowers the total back. On a card the ledger is raise-only (`INV-ADDPAY-021`,
#1353), so the recount's raise stands and the existing refund-ledger-divergence
alert fires for a person to check. That needs Stripe's recorded refunds to back
the raise: since #4444 a card recount never rises above them
([Card recount Stripe cap](#card-recount-stripe-cap)), so with none beyond the
ledger the recount writes nothing. A recount that would need a second retry
fails its inbound event after every other write, and the stored event is
retried after its backoff (#4095), not left until another note arrives.

A live reading's allocations and refund payments are skipped only for a payment
whose row, in either refund-note role, is VOIDED/DELETED when they are written
(`withoutVoidedRefundNoteLinks`). Under a newer live snapshot they are written
as before #4288. No money reader uses a payment's `CREDIT_NOTE_ALLOCATION`
links, and a `REFUND_PAYMENT` reader asks only whether one names the note. An
older allocation link can therefore stay active beside a newer one.

**Account-credit notes take the same rule (#4347, `INV-ADDPAY-041`).** A
cancellation that keeps money as account credit raises an account-credit note,
linked to the payment as `ACCOUNT_CREDIT_NOTE`. Its link was written unjudged,
and the recount counted the reading itself, so an older AUTHORISED reading
landing after a void put the refund back. Now:

- every write of that link goes through `keepStoredRefundNoteVoid`
  (`isAccountCreditNoteLinkOf`, a predicate of its own: the role is never in
  `REFUND_NOTE_LINK_ROLES`). It locks only that row: no Payment row, no
  sibling, no pointer. A kept write leaves `active` as the row holds it, because
  the outbox's "already linked" check and the credit-lot code read that flag; a
  voided account-credit link stays as active as it was before #4347;
- every writer that records the note's Xero status stamps `providerUpdatedAt`:
  the inbound reconcile, and the outbound create (`createUnappliedXeroCreditNote`),
  which records Xero's whole answer to its create (status, amounts and
  `UpdatedDateUTC`) when that answer carries a timestamp, and stays status-less
  when it does not. Recording the amounts matters: an inbound reading of the same
  snapshot may have landed first, and an equal-stamped write that named only a
  status would null its figures. The other writers record no
  reading and keep the stored stamp: the booking repair's link backfill and the
  outbox's "already linked" completion write no status. A modification's account-credit note keeps its
  status-less link (out of scope);
- the recount counts the note being synced from each payment's own rows as they
  stand now, its refund-note row and its account-credit row
  (`countedNoteRowsCount`): the first row (the refund-note row when there is one)
  must be active, and no row may be VOIDED/DELETED, so an account-credit row
  beside a refund-note row vetoes only by its status. The amount comes from the
  first row. It decides under the Payment row lock as above;
- a reading the note's account-credit row refuses (`readingIsCurrent`, the
  #4447 test: any stored snapshot would keep itself over the reading) does not
  stamp the member's cancellation credit, is not mirrored as outside spend
  (#4270) by the reconcile or the nightly mirror sweep, and posts no allocation
  to the member's ledger. The mirror and the allocation repair re-check it after taking the member's credit lock, so a void
  committing after the reconcile's own check still stops them. The stamp is
  checked once, without that lock: it records which note funds a credit, never
  an amount, and a void landing just after it is the ordinary "stamped, then
  voided" order. A note with no account-credit row keeps its behaviour from
  before #4347.

Stated limits: a Xero reading with no `UpdatedDateUTC`, and a link written
before the stamp existed, order only by "a stored void wins"; no timestamp is
made up. During a blue/green deploy the old colour can still write the link
unjudged until it drains. Account-credit notes an older reading already revived
are not reported (#4336's report covers refund notes only). Lock order:
[Refund-note link writes racing a void](../CONCURRENCY_AND_LOCKING.md#refund-note-link-writes-racing-a-void-4195-4223).

A voided note is never re-adopted (owner decision). `findCanonicalPaymentRefundCreditNote`
skips any note a link records VOIDED or DELETED, whether it arrives as the field,
a refund payment's note, a succeeded create or an active link. The pointer gate
`mayRecordAsCanonicalRefundNote` refuses one, so no retry or repair writes it
back, and the booking repair tool neither offers it as a field backfill nor
counts it as a conflicting reference.

A reissue never gets a note back from Xero that is not its own. A void moves
coverage, so a reissue's key base can equal the voided note's own key or a live
note's. Once a refund note on the payment is voided, the refund-note key (built
the same way for the outbox row's correlation key and the Xero idempotency key,
`refundNoteKeyAfterVoidParts`) ends `:after-void:<ids>`, sorted and hashed when
long. The ids are every refund note, live or voided, recorded at the key's own
watermark (card and per-refund notes) or amount (a single note), or, once a
"Paid another way" close has a voided note, every note its own rows raised. A
link that records no figure is read from its create row, and counts as matching
when that records none either (fail closed). With no void the key is
byte-identical. A card payment's #2901 self-heal reissue follows the same rule.

As a last check, the create path refuses Xero's answer before recording anything
when the note is VOIDED or DELETED or another create row on the payment already
raised it: the row fails with that reason and neither the pointer nor a link is
written, so no key reuse can re-adopt or relabel a note.

Stated limit: a lost attempt's retry keeps its key only while nothing it is keyed
on moves. A void of a note the payment's coverage counted moves a card note's
watermark between the attempt and its retry, so the retry can mint a second note
(true on `main` before #4091 too). A void that adds a matching or unreadable
link to the suffix does the same. Both need a void inside a lost-answer window.

On a bank transfer a void is undone, then asked once (#4162, `INV-ADDPAY-042`).
The inbound sync no longer lowers the refunded total below the payment's own
transaction detail (`INV-ADDPAY-021`); the nightly follow-up moves the detail,
the hand-back's ledger line and the total together and puts the money back on
the refund list. Nothing is re-raised automatically. While a payment holds a
voided note the follow-up has not handled, the floor logs its divergence at
info and raises no alert - including, while report-only, notes the job would
undo, which no screen lists: the count below is where those appear. See
[Voided bank-transfer refund notes](#voided-bank-transfer-refund-notes-4162).
Otherwise the alert is a real shortfall in Xero: usually a refund whose note
was never raised, or a void already answered with its cash kept
([A later refund folded into the first note](#a-later-refund-folded-into-the-first-note-4230)).

**A refund only its note records, beside one on the rows (ALP-1230,
`INV-PAY-196`).** Every writer of a bank transfer's refunded total adds the two
(`readNoteOnlyBesideRows`, in `decideXeroRefundedColumns`): $360 typed into Xero
and an edit's $40 paid back are $400, whether or not the edit's own note is in
Xero yet. It used to store the larger, and a cancel gave the $40 again. A note
recorded after a refund on the rows, or one still on the refund list, may be that refund's paperwork, so its cents
come off what the links count until an officer answers the held refund request.
A card refund Stripe failed later leaves its note in Xero, and one that names no
refund reads as a bank refund. It is matched to a note the app raised for exactly
its cents since it was made, and that note is neither counted nor asked about
(`readFailedCardRefundNotes`). A note typed into Xero never matches: it may be the
same cents sent by bank instead. Where more notes of those cents stand, each
failure still takes one, and every other it could have had is held, whenever it was
recorded, because nothing says what it is. Where no note matches, or a voided one
may have been its own, that much of a later note is held like any other doubt. The
total is counted again once the failure itself is on record, or a cancel straight
after would still take the refund's own note for money that went back.
The officer answering a held refund compares the bank and the cash records with every
refund the app has on record (`readRefundsOnRecord`), never by counting: one paid as account credit is
not at the bank, and a note may be the paperwork for either of two that are. The
note asked about is in the list in no form, even once another question's answer
has counted it as a second refund.
The payment's own live refund note now opens the recount and the audit
(`hasLiveNoteLink`, `loadLiveNoteLinkReach`). The floor sends no shortfall alert
while a held refund waits, while an edit's own note can still be raised
(`editNoteMayStillBeRaised`), or where the note left out is itself that refund's
paperwork.

**A refund request's own note, voided (#4195).** The same void rule holds for
a refund request's own note (`REFUND_REQUEST_CREDIT_NOTE`, `INV-PAY-118`). The
inbound sync writes its voided mirror inactive; it never names the pointer, so
nothing else moves. A request-note link write that names no Xero status (a
retry's, or a completion's) reads the stored row under its row lock in the same
transaction (`keepStoredRefundNoteVoid`, the payment's own notes' rule too), so
a void that committed while it waited keeps the link inactive and its status on
the row. `refundRequestOwnNotes`
never takes a voided note as the request's cover, even a mirror an older release
left active: every reader judges it by its recorded status, so it needs no heal.
When a request's note is raised again, its Xero key is
`payment:<id>:refund-request-credit-note:<request>:v1:after-void:<ids>`, naming
the request's own voided notes. Only a queued row keeps the plain key it was
enqueued under; a row the builder starts itself (an inline retry, or a
re-raise) carries the `after-void` key as its own keys too. The create check
refuses a note any request link records voided. Unlike the payment's one
note, the void moves no refunded total: the inbound repair never reads a
request's note. So the booking repair still counts that request's amount and
never hands its cash to the cancellation's note, until that night's follow-up
undoes the refund (#4391): the undone hand-back then no longer counts, and its
follow-up counts once it is completed.

**A request's paid-back cash in the inbound recount (#4215).** The inbound
repair rebuilds a payment's refunded total (`repairRefundedPaymentBusinessState`)
when a note that resolves to the payment is reconciled: its own refund note
(the cancellation's), its account-credit note, or an edit's note credited to
its invoice (`INV-PAY-126`). A request's own note resolves to no payment, so
its update triggers no recount. On a bank transfer that total follows Xero
down only to the payment's own detail (`INV-ADDPAY-021`, #4162's floor), and
before #4215 the sum held the payment's refund, account-credit and
modification notes but no refund request's cash, so any of those reconciles
read the requests' cash as missing - an edit-note reconcile as well as the
cancellation's. Before the floor that dropped it from the total; with the
floor it raised a false divergence alert, and a total an earlier release had
already dropped stayed low, since the floor never raises one. The recount now adds what each
request's completed hand-back recorded (`COMPLETED_REFUND_REQUEST_HAND_BACK_TASK_WHERE`,
beside `isRefundRequestHandBackTask`: the task's `amountCents`, which is what
its completion moved the total by). It is read from the task, never the
request's note, because that note may still be queued, may have been voided
that day (the nightly follow-up then undoes the cash, and the recount leaves it out, #4391), or was never queued: a request completed
before the booking had an invoice raises none. It is never attributed to the
canonical note (`INV-PAY-118`). The tasks are read after the payment row, so a
request completed between the two reads moves the row and the repair's claim
is lost and re-run, never written without it.

The booking repair tool reads the same rows through the same reader
(`readPaidBackRefundRequests`, #4231): the cash a cancellation's missing note
answers is the refunded total less the requests' paid-back cash, so a request
with no note of its own is never sized into the cancellation's note and then
counted again by the recount. And because a completion queues the request's
own note only against an invoice, a request paid back before the booking had
one is offered that note by the tool once the invoice exists
(`REFUND_REQUEST_NOTE_NOT_QUEUED`, action `QUEUE_REFUND_REQUEST_CREDIT_NOTE`):
queued through the completion's own enqueue
(`enqueueXeroRefundRequestCreditNoteOperation`), keyed by the request and sized
from its task, and only for a request with no request-note CREATE row of any
status and no request-note link. A request whose note was raised and then
voided in Xero has its row, so the tool never re-raises it: the nightly follow-up undoes the refund and a
person is asked ([#4391](#voided-bank-transfer-refund-notes-4162)). The action is **never auto-applied**: a
credit an officer raised by hand in Xero is invisible to the tool, so the
officer checks Xero for one first and then confirms the action by its key
(`--apply-action`). And it is offered **only where the payment has no
cancellation refund note of any kind** - no `xeroRefundCreditNoteId`, no
`REFUND_CREDIT_NOTE` link active or not (`refundNoteSetsForPayments`,
its `notedPaymentIds`, read with `REFUND_CREDIT_NOTE_LINK_WHERE`; the same
read gives each payment's per-refund notes the field backfill skips, ALP-922), and
no refund-note create row that is no request's, whatever its status. Before
#4231 the tool, or an officer, could size the cancellation's note with the
request's cash folded in, and only Xero can say whether it did: an amount the
app recorded goes stale once the note is edited there. So with any
cancellation note the finding goes to a person (`manual_review`) with no
action, in two ordered steps: first always compare the cancellation note's
lines on the booking's invoice in Xero with the cancellation's own refund, and
edit it in place if the request's refund is in it; then raise the request's
own credit by hand only if none exists yet. A note Xero voided, or a create row
withdrawn (`CANCELLED`), holds nothing; for a row still queued or failed the
officer waits for it, or checks its amount in Xero Operations, before raising
anything by hand. Only the offer's finding, where no cancellation note exists,
says a credit already raised is the whole answer. A request's note the app
never queued has no outbox row to mark resolved in Xero, so a credit raised by
hand leaves either finding standing; an officer reads it against Xero.

**Deploy and rollback note (#4215).** No schema changes. A payment is only
recounted when Xero sends an event for one of the notes above, which may never
happen again, so a damaged payment may never heal by itself. Three populations
need the two checks below: payments damaged before this release shipped;
payments either colour damages during the switch window, while both serve and
the old colour's inbound worker still runs the old recount on any reconcile
(stop it before the new release takes over, as for #4091); and, after a
rollback, every payment the previous release recounts or repairs until rolling
forward again. A previous release that already has #4162's floor never lowers
a total below its rows, so on it only the too-high check below can grow; one
without the floor drops request cash as before. The previous release's repair tool nets only the requests'
notes, so do not apply its refund-note actions on a payment with a paid-back
request. Run both checks after rolling forward, and again once the old colour
has stopped. Both compare the payment's refunded total with its charge rows
(`PaymentTransaction`): a request's paid-back cash stays on the rows, which the
recount never writes. `starts_with` matches the key prefix exactly.

*Refunded total too low* - a recount dropped a request's cash. The settled-cash
audit (`pnpm run payments:audit-ib-settled-cash`, #3979) lists only totals
above the rows, never below, so list these (read-only):
`SELECT p.id, p."bookingId", p."refundedAmountCents", (SELECT SUM(t."refundedAmountCents") FROM "PaymentTransaction" t WHERE t."paymentId" = p.id) AS "rowsRefundedCents", (SELECT SUM(m."amountCents") FROM "ManualRefundTask" m WHERE m."paymentId" = p.id AND m.kind = 'CANCELLED_BOOKING_HAND_BACK' AND m.status = 'COMPLETED' AND starts_with(m."occurrenceKey", 'refund-request-hand-back:')) AS "requestsPaidBackCents" FROM "Payment" p WHERE p.source = 'INTERNET_BANKING' AND EXISTS (SELECT 1 FROM "ManualRefundTask" m WHERE m."paymentId" = p.id AND m.kind = 'CANCELLED_BOOKING_HAND_BACK' AND m.status = 'COMPLETED' AND starts_with(m."occurrenceKey", 'refund-request-hand-back:')) AND p."refundedAmountCents" < (SELECT SUM(t."refundedAmountCents") FROM "PaymentTransaction" t WHERE t."paymentId" = p.id) ORDER BY p.id`.
A payment whose canonical note Xero voided can be listed too: a release before
#4162 lowered the total for a void without touching the rows (#4091), and the
nightly follow-up (`INV-ADDPAY-042`) moves the rows only once its writes are
switched on. So an officer checks each listed payment in Xero before healing
it, and leaves a voided one to that follow-up. To heal one, replay a stored event for one of its notes: Xero,
Inbound events, the `CREDITNOTE` event for the payment's cancellation or
account-credit note, then Replay (finance edit permission). The replay reads
the note from Xero again and writes nothing there, and its recount now keeps
the request's cash. Find the events with (read-only; put the payment's id in
both places):
`SELECT e.id, e."resourceId", e.status, e."createdAt" FROM "XeroInboundEvent" e WHERE e."eventCategory" = 'CREDITNOTE' AND e."resourceId" IN (SELECT p."xeroRefundCreditNoteId" FROM "Payment" p WHERE p.id = '<payment id>' UNION SELECT l."xeroObjectId" FROM "XeroObjectLink" l WHERE l."localModel" = 'Payment' AND l."localId" = '<payment id>' AND l."xeroObjectType" = 'CREDIT_NOTE' AND l.role IN ('REFUND_CREDIT_NOTE', 'ACCOUNT_CREDIT_NOTE')) ORDER BY e."createdAt" DESC`.
The booking repair tool does not run the recount, so it cannot heal one. Any
later refund the app records on the payment also resets the refunded total from
the rows (`reconcilePaymentAggregates`, plus any
[correction counted on a paid bank transfer](#a-recount-of-the-rows-keeps-a-counted-correction)),
which heals it - but which equally
puts back cash a voided canonical note had taken out of the total before
#4162 (#4091), so it is no remedy for a payment listed for that reason. A payment with no
stored event for any of its notes and no later refund has no on-demand
trigger: it heals on the next Xero event for one of those notes, and until
then its refunded total reads low and the officer treats the rows' figure as
the cash handed back.

*Refunded total too high* - a request's cash counted twice. Before this
release, a request paid back before the booking had an invoice queued no note
of its own, and the repair tool (or an officer by hand) could raise the
cancellation's note for the whole refunded total, the request's cash included.
The new recount adds the request's cash beside that note, so the payment reads,
say, $200 refunded against $150 on its rows. List these (read-only; only
requests with no request-note CREATE row, read by the row's payload or its
key, and no request-note link, as the repair tool reads it):
`SELECT p.id, p."bookingId", p."refundedAmountCents", (SELECT SUM(t."refundedAmountCents") FROM "PaymentTransaction" t WHERE t."paymentId" = p.id) AS "rowsRefundedCents", (SELECT SUM(m."amountCents") FROM "ManualRefundTask" m WHERE m."paymentId" = p.id AND m.kind = 'CANCELLED_BOOKING_HAND_BACK' AND m.status = 'COMPLETED' AND starts_with(m."occurrenceKey", 'refund-request-hand-back:') AND NOT EXISTS (SELECT 1 FROM "XeroSyncOperation" o WHERE o."localModel" = 'Payment' AND o."localId" = p.id AND o."entityType" = 'CREDIT_NOTE' AND o."operationType" = 'CREATE' AND (o."requestPayload"->>'refundRequestId' = substr(m."occurrenceKey", 26) OR starts_with(o."correlationKey", 'payment:' || p.id || ':refund-request-credit-note:' || substr(m."occurrenceKey", 26) || ':'))) AND NOT EXISTS (SELECT 1 FROM "XeroObjectLink" l WHERE l."localModel" = 'Payment' AND l."localId" = p.id AND l."xeroObjectType" = 'CREDIT_NOTE' AND l.role = 'REFUND_REQUEST_CREDIT_NOTE' AND l.metadata->>'refundRequestId' = substr(m."occurrenceKey", 26))) AS "requestsWithoutNoteCents" FROM "Payment" p WHERE p.source = 'INTERNET_BANKING' AND EXISTS (SELECT 1 FROM "ManualRefundTask" m WHERE m."paymentId" = p.id AND m.kind = 'CANCELLED_BOOKING_HAND_BACK' AND m.status = 'COMPLETED' AND starts_with(m."occurrenceKey", 'refund-request-hand-back:') AND NOT EXISTS (SELECT 1 FROM "XeroSyncOperation" o WHERE o."localModel" = 'Payment' AND o."localId" = p.id AND o."entityType" = 'CREDIT_NOTE' AND o."operationType" = 'CREATE' AND (o."requestPayload"->>'refundRequestId' = substr(m."occurrenceKey", 26) OR starts_with(o."correlationKey", 'payment:' || p.id || ':refund-request-credit-note:' || substr(m."occurrenceKey", 26) || ':'))) AND NOT EXISTS (SELECT 1 FROM "XeroObjectLink" l WHERE l."localModel" = 'Payment' AND l."localId" = p.id AND l."xeroObjectType" = 'CREDIT_NOTE' AND l.role = 'REFUND_REQUEST_CREDIT_NOTE' AND l.metadata->>'refundRequestId' = substr(m."occurrenceKey", 26))) AND p."refundedAmountCents" > (SELECT SUM(t."refundedAmountCents") FROM "PaymentTransaction" t WHERE t."paymentId" = p.id) ORDER BY p.id`.

The settled-cash audit lists the same payments under `folded`, a label that
misleads here: no credit note was folded in, the request's cash is counted by
both the cancellation's note and the recount.

*Every request the repair tool sends to a person* - the same folding, found
before the recount has raised anything, whatever the payment's refunded total:
each request the tool would note, on a payment with a cancellation note, as
the tool reads one (read-only; the payment's pointer, a `REFUND_CREDIT_NOTE`
link active or not, or a refund-note create row that is no request's, a row
naming no queue type included):
`SELECT p.id, p."bookingId", p."refundedAmountCents", (SELECT SUM(t."refundedAmountCents") FROM "PaymentTransaction" t WHERE t."paymentId" = p.id) AS "rowsRefundedCents", (SELECT SUM(m."amountCents") FROM "ManualRefundTask" m WHERE m."paymentId" = p.id AND m.kind = 'CANCELLED_BOOKING_HAND_BACK' AND m.status = 'COMPLETED' AND starts_with(m."occurrenceKey", 'refund-request-hand-back:') AND NOT EXISTS (SELECT 1 FROM "XeroSyncOperation" o WHERE o."localModel" = 'Payment' AND o."localId" = p.id AND o."entityType" = 'CREDIT_NOTE' AND o."operationType" = 'CREATE' AND (o."requestPayload"->>'refundRequestId' = substr(m."occurrenceKey", 26) OR starts_with(o."correlationKey", 'payment:' || p.id || ':refund-request-credit-note:' || substr(m."occurrenceKey", 26) || ':'))) AND NOT EXISTS (SELECT 1 FROM "XeroObjectLink" l WHERE l."localModel" = 'Payment' AND l."localId" = p.id AND l."xeroObjectType" = 'CREDIT_NOTE' AND l.role = 'REFUND_REQUEST_CREDIT_NOTE' AND l.metadata->>'refundRequestId' = substr(m."occurrenceKey", 26))) AS "requestsWithoutNoteCents", p."xeroRefundCreditNoteId" FROM "Payment" p WHERE p.source = 'INTERNET_BANKING' AND EXISTS (SELECT 1 FROM "ManualRefundTask" m WHERE m."paymentId" = p.id AND m.kind = 'CANCELLED_BOOKING_HAND_BACK' AND m.status = 'COMPLETED' AND starts_with(m."occurrenceKey", 'refund-request-hand-back:') AND NOT EXISTS (SELECT 1 FROM "XeroSyncOperation" o WHERE o."localModel" = 'Payment' AND o."localId" = p.id AND o."entityType" = 'CREDIT_NOTE' AND o."operationType" = 'CREATE' AND (o."requestPayload"->>'refundRequestId' = substr(m."occurrenceKey", 26) OR starts_with(o."correlationKey", 'payment:' || p.id || ':refund-request-credit-note:' || substr(m."occurrenceKey", 26) || ':'))) AND NOT EXISTS (SELECT 1 FROM "XeroObjectLink" l WHERE l."localModel" = 'Payment' AND l."localId" = p.id AND l."xeroObjectType" = 'CREDIT_NOTE' AND l.role = 'REFUND_REQUEST_CREDIT_NOTE' AND l.metadata->>'refundRequestId' = substr(m."occurrenceKey", 26))) AND p."xeroInvoiceId" IS NOT NULL AND (p."xeroRefundCreditNoteId" IS NOT NULL OR EXISTS (SELECT 1 FROM "XeroObjectLink" c WHERE c."localModel" = 'Payment' AND c."localId" = p.id AND c."xeroObjectType" = 'CREDIT_NOTE' AND c.role = 'REFUND_CREDIT_NOTE') OR EXISTS (SELECT 1 FROM "XeroSyncOperation" c WHERE c."localModel" = 'Payment' AND c."localId" = p.id AND c."entityType" = 'CREDIT_NOTE' AND c."operationType" = 'CREATE' AND coalesce(c."queueType", c."requestPayload"->>'queueType', 'REFUND_CREDIT_NOTE') = 'REFUND_CREDIT_NOTE' AND c."requestPayload"->>'refundRequestId' IS NULL AND position(':refund-request-credit-note:' in coalesce(c."correlationKey", '')) = 0)) ORDER BY p.id`.

To remedy a payment from either list, work in two steps, in this order. A
credit already raised for the request never makes the first step unnecessary:
a folded note beside it would still credit the request twice.

1. **Always check the cancellation note.** Compare its lines on the booking's
   invoice in Xero with the cancellation's own refund (the booking's
   cancellation in the app, or its refund lines in Xero); quote no figure
   worked out from the totals, which the recount may already have moved. If
   the request's refund is in it, edit the note **in place** so its lines carry
   only the cancellation's own refund. A note Xero voided, or a create row
   withdrawn (`CANCELLED`) in Xero Operations, holds nothing; for a row still
   queued or failed there, wait for it or check its amount in Xero Operations
   before going on.
2. **Then the request's own credit.** Check the booking's invoice in Xero for a
   credit already raised for the request (its amount is the request's
   paid-back cash). Raise the request's own credit note by hand in Xero only if
   none exists yet, so Xero carries each refund once.

Editing in Xero: an approved credit note can be edited only once its
allocations and refund payments are removed; remove them, change the lines,
then allocate and record the refund payment again. Removing a refund payment
that was reconciled unreconciles its bank statement line, which must then be
matched again. A lock date blocks both editing and voiding a note dated before
it: the club's adviser lifts the lock for the change, or the payment is
escalated to the treasurer. **Never void the note**: on a bank transfer a void
is #4162's to carry - the nightly follow-up undoes the hand-back it recorded
and puts the money back on the refund list as owed, and a replacement raised by
hand is linked to nothing. Where Xero will not let the note be edited at all,
void it and let #4162 take it (only once
`XERO_ENABLE_BANK_REFUND_VOID_WRITES=true`; before that nothing moves): a note
holding two refunds matches no single hand-back, so it is listed on Stuck
States, where a person picks the cancellation's own refund; that refund then
comes back on the refund list, answered "Already in Xero" with the number of
the replacement note raised by hand for the cancellation's own refund. The
note's update event recounts the payment either way. The repair tool's
finding for the request stays: it cannot see a credit raised by hand.

Stated limit of both checks: the rows are not the whole story wherever an
invoice correction legitimately puts the refunded total above them
(`INV-PAY-126`). Such a payment can be missed by the too-low check, its
correction hiding a dropped request, and listed by the too-high check without
a double count. An officer reads each listed payment's notes in Xero before
acting, and treats a payment with an invoice correction as needing that read
even when it is not listed.

**A voided request note is undone, then asked about once (#4391, owner
decision).** The nightly follow-up below takes the request's refund back out of
the payment's records and puts it on Money to settle, where a person's answer is
the only thing that re-raises the note. No retry does, whatever its row's state.
Every retry door on Xero Operations (Retry all, a row's Retry and its Requeue,
through `enqueueXeroSyncOperationRetry`) and the queued retry's worker
(`retryXeroSyncOperation`) refuse, with a 409 saying where the refund is settled,
a request-note create row whose request's own note Xero voided with nothing live
replacing it (`isRetryOfVoidedRefundRequestNote`). So do the request's PARTIAL
row, a FAILED row that names its note, and a stale FAILED row from before the note
was raised. The one exception is the fresh note a person asked for: its row names
every voided note of the request (`afterVoidCreditNoteIds`), so if it fails it may be retried as itself, with
the same key and date. Where it failed because its date is locked, Retry all and
the booking repair tool leave it alone, as somebody was told to raise it by hand.
The panel may show a stale FAILED row as Repaired when a SUCCEEDED row shares its
plain correlation key, and the booking repair tool reports such a request with no
Retry (`refundRequestNoteVoidedWithNoLive`).

**Deploy and rollback note (#4091).** The previous release writes a voided
canonical bank-transfer mirror active, re-adopts a voided note through its
succeeded create, and sends the plain key, so a reissue there can get the voided
note back from Xero. Stop and drain every old-colour refund-note writer before
the new release queues or writes refund notes: outbox, inbound and retry
workers, plus web/direct retry paths. The old canonical writer takes sibling
rows before its own row; #4223 takes its own row first. Both writing the same
note with an active historical sibling can deadlock (40P01), so mirror healing
does not make mixed execution compatible. Before rollback, stop and drain the
new release's same writers before restarting old ones; after rolling forward,
stop and drain the old writers again before enabling the new ones. A retry of
a row the old code first attempted, on a payment that already has a matching
void, gets the new key and so may mint a fresh note beside one the lost
attempt raised; the scoping above makes that rare. Before rolling back, and after rolling forward, list the rows at risk
(read-only):
`SELECT "localId", "xeroObjectId", "updatedAt" FROM "XeroObjectLink" WHERE "localModel" = 'Payment' AND role = 'REFUND_CREDIT_NOTE' AND active AND upper(trim(metadata->>'status')) IN ('VOIDED', 'DELETED')`
(voided mirrors still active), and
`SELECT o.id, o."localId", o.status, o."correlationKey" FROM "XeroSyncOperation" o WHERE o."localModel" = 'Payment' AND o."entityType" = 'CREDIT_NOTE' AND o."operationType" = 'CREATE' AND o.status IN ('PENDING', 'RUNNING', 'WAITING_PAYMENT', 'FAILED', 'PARTIAL') AND EXISTS (SELECT 1 FROM "XeroObjectLink" l WHERE l."localModel" = 'Payment' AND l."localId" = o."localId" AND l.role = 'REFUND_CREDIT_NOTE' AND upper(trim(l.metadata->>'status')) IN ('VOIDED', 'DELETED'))`
(unfinished refund-note creates on a payment with a void). Let each listed create
finish on one colour; the nightly `link-cleanup` heals a listed mirror (#4161).
While the previous colour still runs its cleanup, it can flip a voided mirror
inactive without moving the pointer (#4192's state); the next nightly run on
the new release heals that too.

**Deploy and rollback note (#4195).** The previous release keeps a voided
request-note mirror active, takes it as the request's cover and sends the
request's plain key. An old-colour retry can therefore get the voided note back
from Xero, and its completion rewrites the link's metadata without the status,
re-arming the link where no later reader can see the void. Stop the old
colour's outbox and retry workers before the new release takes over, and do
not retry request-note rows from the old colour during the switch. Before
rolling back, and after rolling forward, list the request mirrors still active
that record a void (read-only):
`SELECT "localId", "xeroObjectId", "updatedAt" FROM "XeroObjectLink" WHERE "localModel" = 'Payment' AND role = 'REFUND_REQUEST_CREDIT_NOTE' AND active AND upper(trim(metadata->>'status')) IN ('VOIDED', 'DELETED')`.
The new release reads each as voided without a heal, and since #4391 its nightly
follow-up undoes the refund and asks about it on Money to settle.
That check cannot find a link the old colour re-armed with its status
stripped: nothing local records the void any more. So also list every
request-note create that completed during the switch window, and check each
note in Xero (read-only; set the window's start and end, in UTC):
`SELECT id, "localId", "xeroObjectId", status, "completedAt" FROM "XeroSyncOperation" WHERE "localModel" = 'Payment' AND "entityType" = 'CREDIT_NOTE' AND "operationType" = 'CREATE' AND ("requestPayload"->>'refundRequestId' IS NOT NULL OR "correlationKey" LIKE '%:refund-request-credit-note:%') AND "completedAt" BETWEEN '<window start>' AND '<window end>' ORDER BY "completedAt"`.
A note Xero shows VOIDED there is a voided note the request still treats as
live: nothing local records the void, so the follow-up cannot see it. Use **Sync from
Xero now** on that booking, which re-reads the note; the next night handles it.

Internet-banking settlement rides this flow: when an invoice is
paid in Xero **with cash evidence** (`amountPaid` > 0, falling back to actual
payment records; operator-applied overpayments/prepayments count), the
matching local payments/bookings are flipped here, and the receipt is recorded
at the cash the invoice collected, not the figure the payment was born with,
whenever that cash is this payment's alone (#3979, `INV-PAY-125`). A PAID event produced by
credit-note allocation — the app's own invoice-clearing notes do exactly that
on every unpaid-IB cancellation — settles nothing (#1435): identifiers are
stamped for linkage only, admins are alerted if the booking is still live,
and a payload with no readable cash field fails the event into the
FAILED-retry sweep rather than settling blind (`INV-PAY-026`). An overpayment or
prepayment it lists, unless known to be $0, is read as part of the cash instead.
Both credit-minting arms — cash landing on an already-cancelled booking's stale invoice, and the
late-capacity-failure cancel — mint member credit sized by the invoice's
quantified cash, clamped to the receipt's figure (#1357/#1459, which since
#3979 is that cash itself whenever it was recorded) and, across all payments
matched to one invoice, to the invoice's remaining cash (#1505): a mixed
cash+allocation invoice credits only the cash portion, the admin alert names
both amounts so the allocation source gets verified (since #3979 the invoice's
total less the member's own applied credit, against the cash). Verified cash
arriving after a mint, or after an organisation's hand-back, never credits
automatically: it raises one hand-back task for the excess and a further receipt
(ALP-1117, `INV-PAY-025`). The task is the record; the email about it is
best-effort, and a crash just after the commit loses it. When a member's extra is marked paid
back, the payment's refunded total may leave out the earlier account credit until
the refund's own note is in Xero, so approve no refund appeal before then.
When the earlier transfer came before the cancel, which settled it under the
policy, no late credit or task is on record, and the payment's own receipts say
what was dealt with, if they prove it (ALP-1131, `INV-PAY-184`). Where they do
not, because one was recorded at the stored figure or is not a bank transfer's,
two bookings share the invoice, or the payment is or was once on another one
(retired links count, the repair tool's reserved rows do not), nothing is owed.
If the invoice then holds more than the receipts do, officers get an alert of its
own, once for each higher invoice total, asking only about what no earlier one
named; a send that is lost is retried, three times in all. A receipt stored above
the real cash keeps that quiet: $300 recorded before #3979 on an invoice that took
$200, then $100 late, says nothing. The same applies to a first transfer
that left nothing to credit or hand back, and to an organisation's booking
cancelled for want of beds in v0.15.0 or older, which has no task (the ALP-1111
report lists it). Money the invoice took before the cancel that never reached a
receipt cannot be told from later money, so the task covers it too. An invoice
that Xero reports again may raise a task for money somebody already returned by
hand, so the task says to check first.
Each task keeps the Xero ids of the payments a full reading listed when it was
raised, and the receipt written with it (ALP-1136, `INV-PAY-188`). One closed as
"The money never arrived" sets that receipt to 0, and the invoice is then read from
Xero once more, because a real payment may have landed while the task was open
(`late-cash-reread.ts`). The close's own transaction stores that reading as a
`XeroInboundEvent` for the invoice (source `late-transfer-never-arrived`), so a
restart or a failed read does not lose it. After the commit the app runs that
event at once, trying Xero twice at most, seconds apart, because an officer
waits on it. If that does not finish, the close stands, the officer is told the
app will try again by itself, and the inbound job takes the event like any
other, with the usual retry after a failure. A task with no ids kept stores no
reading, because the mistake could still be listed; the officer is told to sync
the booking once it is out of Xero. An answer that does not give the invoice's
cash in full decides nothing and is not read again by itself, so the officer is
told the same (ALP-1202): the settle's stored answer says so
(`invoiceCashIncomplete`), whether the door's run or the inbound job finished it
before the door looked. A reading finished later, and still incomplete (or
finished with no answer stored), is told to the finance contacts instead, in one
**Xero Sync Error** email (`xero-inbound/never-arrived-reread-alert.ts`,
ALP-1223). The inbound cron works out what is owed from the finished events, ten
minutes after each finished and for a week; the door that tells its officer to
sync takes the same once-ever claim first, so no email follows. Stated limits: if
that claim could not be written, the email goes as well; if the app stops after
it, before the officer's answer arrives, nobody is told; and the email still goes
when the invoice was read in full by something else in the meantime. The release
before this one told its officer but recorded no claim, so the first inbound run
after the upgrade also sends one email for each reading of the past week that
was incomplete or has no answer stored.
While a deploy or a rollback overlaps, a server on the release before can leave such a task in ways this
release reads for what they are (`late-cash-older-server.ts`; the migration's
row in `BLUE_GREEN_MIGRATION_SAFETY.tsv` lists each). A payment that stays in Xero after such a close is left out of the next reading; once it is gone, all the cash
there is owed as usual. One closed as "Raised in error" counts as dealt with for
ever, because the member may have been credited by hand: if its payments have
changed, the same alert goes once and no task is raised for that part.
Two never-settled payments on one invoice each mint no more than the invoice's
cash NOT already minted for the other (a defensive invariant — no app flow
produces that shape: `Payment.xeroInvoiceId` is unique and the settle writes it,
so the second payment's settle is refused, rolls back and fails the event for an
operator; the payment already holding the invoice settles first, then the rest by
id, so a refused one never keeps the holder from settling (ALP-1153); the
remaining-cash read-back happens inside each payment's
reconcile transaction under the shared advisory lock, so it stays idempotent
under retry, and a capped mint raises the same loud alert, never a silent
overmint). An organisation's booking is credited by neither arm: both raise one
hand-back task instead (ALP-1111, below). The late-capacity-failure cancel also restores the booking's applied
account credit in full, under the per-member credit-ledger lock and only once
no applied-credit deallocation is unconverged (#3792). The inbound credit-note
sync leaves settled credit alone even when the cancellation gave back nothing,
whatever else paid for the booking.
The treasurer can allocate the amount kept across several notes without an
alert, and a sync that finds nothing changed says nothing (`INV-PAY-194`). A cut
or removal in Xero, at its own amount, or a rise above the amount kept raises
`applied-credit-restored-booking-allocation-change` and records a critical `xero`
audit row (`INV-PAY-019`). The alert is stored as owed in the change's own
transaction and sent once, whatever other Xero errors have used the hourly limit
(`xero-cancelled-credit-told`, `INV-INT-042`).

```mermaid
sequenceDiagram
    autonumber
    participant XERO as Xero
    participant WH as /api/webhooks/xero
    participant DB as Postgres<br/>(XeroInboundEvent / ProcessedWebhookEvent)
    participant W as xero-inbound-reconciliation
    participant REC as Per-entity reconcilers
    participant BIZ as Booking / payment / membership state

    XERO->>WH: POST events (HMAC signature)
    WH->>WH: verify HMAC-SHA256 (timing-safe), bound body/count
    loop each event
        WH->>DB: recordXeroInboundEvent(RECEIVED,<br/>unique correlationKey — duplicate-safe)
    end
    WH-->>XERO: 200 ok
    WH--)W: after(): runXeroInboundReconciliationCycle<br/>(batch ≤10, ≤3 batches; cron ?task=inbound sweeps)

    loop claimed events (RECEIVED, or FAILED past backoff)
        W->>DB: claim → PROCESSING; dedupe via ProcessedWebhookEvent
        W->>DB: startXeroSyncOperation(INBOUND, WEBHOOK_RECONCILE)
        W->>REC: processXeroInboundEvent(event)
        alt CONTACT
            REC->>BIZ: refresh contact cache + member link,<br/>managed group sync, membership backfill
        else INVOICE (paid)
            REC->>BIZ: syncInternetBankingPaymentsForPaidInvoice:<br/>cash-gated (#1435) — with cash evidence flip IB<br/>payments → PAID, confirm booking, bed allocation,<br/>waitlist, emails; allocation-only PAID settles nothing<br/>(identifier stamp + live-booking admin alert)
            REC->>BIZ: syncGroupSettlementForPaidInvoice:<br/>same cash gate; with cash evidence flip all<br/>joiner bookings on the organiser invoice
            REC->>BIZ: refresh linked subscriptions
        else PAYMENT / CREDIT-NOTE
            REC->>BIZ: reconcile payment / credit note:<br/>refund business-state repair,<br/>account-credit allocation repair
        end
        W->>DB: complete op + mark event PROCESSED<br/>(on error: FAILED + backoff, release dedupe claim)
    end

    Note over W: then cursor-driven incremental reconciliation<br/>(XeroSyncCursor + minimum intervals):
    W->>REC: contacts changed since cursor (syncContactsFromXero)
    W->>REC: membership invoices since cursor
    W->>REC: invoice reconciliation driver
```

Operator replay (`/api/admin/xero/inbound-events/[id]/replay`) deletes the
dedupe row, resets the event to RECEIVED, and reprocesses it synchronously —
allowed for FAILED/PROCESSED events and for PROCESSING events older than the
staleness threshold (dead-worker takeover).

### A payment deleted in Xero (#4531)

Xero leaves a deleted payment out of its invoice's (and credit note's)
`Payments`, and the inbound reconcile writes payment links only for the
payments a payload names. So a payment deleted in Xero, typically during bank
reconciliation when the treasurer deletes the app's payment and enters it again
by hand, kept its link active for good, and the document read as paid twice.
Rule: `INV-INT-031`.

When `reconcileXeroInvoice` or `reconcileXeroCreditNote` runs, after its own
payment-link writes, it retires those links
(`xero-inbound/deleted-payment-links.ts`):

- **Candidates come from absence, and only from a trusted payload.** A
  candidate is an ACTIVE `PAYMENT` link of one of the document's related local
  rows, of a role that document's own reconcile writes, whose
  `metadata.invoiceId` (or `creditNoteId`) names the document and whose payment
  the payload does not list. The roles are `INVOICE_DERIVED_PAYMENT_ROLES`
  (primary, supplementary and subscription payments) for an invoice and
  `REFUND_PAYMENT` for a credit note: a refund payment's link also names the
  invoice it refunds, but the payment sits on the credit note, so an invoice
  read never asks about it. A payload nominates nothing when it has no
  `Payments` list, when a listed payment lacks an id or a readable amount, or,
  for an invoice, when the module's own degraded-shape guard finds the cash
  incomplete (`quantifyXeroInvoiceCashCents`) or a finite `AmountPaid` differs
  from the listed payments' sum (a truncated list). Both read that sum through
  one helper, `sumListedXeroPaymentCents`.
- **Only Xero's word retires.** Each candidate payment is fetched once
  (`GET /Payments/{id}`, `confirmXeroPaymentDeleted`). Only a payment Xero
  reports DELETED, filed under this document when Xero names one, is retired.
  A live payment, a failed or empty answer, or a payment filed elsewhere is
  left active and logged. The fetch is one attempt: no retry and no backoff
  sleep inside a reconcile, and it never arms the process-wide outage breaker
  (`DEFERRABLE_XERO_READ`). A rate limit (429) or a server error defers it.
- **The retire.** One `updateMany` per link, guarded on the row still being
  active with the metadata it was read with, writes `active = false` and
  `metadata.status = "DELETED"`, keeping every other field. A lost guard
  re-reads and tries once more. It is compared as a value, not by `updatedAt`:
  two writes in one millisecond share a timestamp, and the real-database proof
  caught exactly that overwrite. Each retired link gets an audit row (source
  `xero-inbound-deleted-payment-retired`) whose summary says it was retired. A
  replay finds no candidate.
- **Not while an operation that reads the link may still run.** Some writers
  skip re-sending a payment while an active link records it. Their payment is
  made by a separate operation that writes the link before the parent
  completes, so a parent whose completion failed retries with the link in
  place, and retiring the link then would let that retry pay again. So no link
  is retired while an operation that may run again holds it
  (`findRerunnableOperation` in `xero-inbound/deleted-payment-holdback.ts`, over `rerunnableOperationWhere`: live, or FAILED
  or PARTIAL and still `replayable`, and not resolved by an officer in Xero; a
  REQUEUE row or one marked non-replayable never runs again and holds nothing).
  Two places are checked:
  - **The link's own record** (`localModel`/`localId`): the booking change's
    card receipt, the primary invoice's PARTIAL payment repair, and the kept
    late capture's invoice.
  - **The same booking, across records:** a card receipt (on a
    `PaymentTransaction`) refuses while a supplementary invoice's payment link
    (on a `BookingModification`) is active (`bookingHasPaidUnnamedSupplementary`),
    and a supplementary invoice reads the receipts' links the other way
    (`anchorCaptureHasReceipt`). So a supplementary payment link waits for the
    booking's open card receipts, and a receipt's link for the booking's open
    supplementary invoices.

  It is asked immediately before each guarded write rather than in one
  transaction with it, because no writer can make the answer wrong in between.
  An operation leaves the set by finishing, which only holds back more than
  needed. It never re-enters the set (a recorded outcome is final,
  `INV-INT-029`, and a retry claim moves FAILED or PARTIAL to RUNNING, inside
  it), and a new operation never holds this payment's link. A held link stays
  active, is marked with the operation that held it, and is retired by the
  scheduled re-check once that operation is done. A payment whose every link is
  held is not asked about.
- **A candidate Xero could not judge is re-checked.** A deferred candidate, or
  one whose answer failed, is marked in its own metadata
  (`deletionCheckPending`, when it was first marked, and how many answers
  failed), through the same guarded write. The inbound cron cycle
  (`runXeroInboundReconciliationCycle`) then runs
  `recheckPendingDeletedPaymentLinks` at most every six hours. It claims the
  slot before any call (it creates the `DELETED_PAYMENT_RECHECK` sync cursor
  once, or moves it forward only if six hours have passed, in one guarded
  write), so the cron and every webhook's kick cannot each spend the cap. It
  reads only marked links, least recently written first, under the same cap
  and budget gate, and judges each against the document its role records it on
  (`documentNamedByLink`: a refund payment against its credit note). It
  retires a confirmed one and clears the marker from a live one. It counts
  another failed answer, which moves that link to the back of the queue, as
  does a check that is held back again. After `MAX_DELETION_CHECK_ATTEMPTS` (5)
  failed answers it stops asking on its own: the link stays active, the
  marker records when it gave up, an error is logged, and only a fresh read of
  its document or the backfill asks again. It logs what it left active and
  never fails the cycle. A paid invoice is rarely read again, so without this
  a deferral would have lasted until someone ran the backfill.
- **Never re-adopted.** A retired payment is absent from every later payload,
  so no inbound write touches it again. A payload or payment read that reports
  a payment DELETED writes its link inactive (`isDeletedXeroPaymentStatus`), on
  the invoice, payment and credit-note paths alike. A hand-entered replacement
  is in the payload, so it is never a candidate and stays active.

**Xero call budget.** Per invoice or credit-note reconcile: no extra call when
every active candidate-role link of the document is in the payload, which is
the steady state (one indexed query). Otherwise one `GET /Payments/{id}` per
distinct missing payment, at most `MAX_DELETED_PAYMENT_CONFIRMATIONS_PER_RECONCILE`
(5); none for a degraded payload. The scheduled re-check spends at most 5 calls
a run and claims at most one run every six hours, so at most 20 a day, and none
while no link is marked; a link it never gets an answer for costs at most 5
calls in all. Every one of these is a deferrable call: it is not made once
today's recorded usage reaches the usage panel's "critical" threshold (85% of
its 1,000-call budget, `xeroDailyBudgetAllowsDeferrableCall`), nor while Xero's
own daily-limit or outage cooldown is in force. A deferred candidate stays
active, is marked, and is reported in the reconcile's result
(`deletedPaymentLinks`, kept on the inbound operation's response). The event
still succeeds, because failing it would retry into the same exhausted budget.
A deletion therefore costs one call once, plus one per later read or re-check
while it stays deferred or unanswered.

Nothing here runs in a transaction, and the provider call sits between short
link writes (`INV-INT-003`). Lock classification: [Retiring a deleted Xero
payment's link](../CONCURRENCY_AND_LOCKING.md#retiring-a-deleted-xero-payments-link-4531).

Stated limits:

- An invoice whose payload carries no `Payments` list at all (if Xero ever
  omits it once the only payment is deleted) is never nominated.
- A reconcile holding a reading taken before the deletion can write the link
  live again after the retire. The next read nominates it again.
- A booking change's card payment (`ADDITIONAL_CAPTURE_PAYMENT`) is linked to
  its `PaymentTransaction`, which is never among an invoice's related local
  rows, so the inbound reconcile never nominates it. Only the backfill retires
  one, and its audit row is skipped, because the audit writer resolves no
  subject for a `PaymentTransaction`.

The report-only backfill covers all three, and every deletion from before
#4531 (`xero-deleted-payment-link-backfill`, runbook in
[`MAINTENANCE.md`](../MAINTENANCE.md#retire-links-to-payments-deleted-in-xero-4531)).
Its dry run changes no link. It pages Xero's DELETED payments oldest change
first (ceil(N/100) calls, at most 50), or with `--payment` asks about just
those ids, one call each. `--apply` adds one confirming call per listed
candidate payment it checks; a `--payment` id's direct answer is already that
confirmation.

### Card recount Stripe cap

`INV-PAY-126`, #4444. The inbound recount (`repairRefundedPaymentBusinessState`,
through `decideLinkedRefundedTotalCents`) finds every payment's modification
notes by its Xero invoice, whatever its source. The inbound sync links an
edit's note and its allocation to the edit, not the payment, so before #4444 a
later note's recount dropped a card payment's earlier edit notes and raised a
false refund-ledger-divergence alert. A note two payments reach counts once
([Shared credit notes](#shared-credit-notes), #5466).

**The cap (owner decision, 23 Nov 2026, on
[#4444](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/4444)).** A
card payment's recounted total never rises above the refunds Stripe recorded
for it: the larger of its stored total and its `PaymentRefund` rows, failed and
cancelled ones left out (`capCardRefundedTotalAtStripeRefunds`). It is the cap
#3653 set for organiser children (`INV-PAY-114`), now applied to every card
payment. Before #3993 one card refund could be raised as two Xero notes: the
edit's note allocated to the invoice and the nightly self-heal's refund note on
the payment. They have two ids, so counting each note once does not catch them;
the cap keeps them from reading as twice the money. The accepted cost: where
Xero shows a refund before Stripe's sync records it, the total waits for that
sync, which raises it itself. The cap raises no alert; the raise-only floor
(`INV-ADDPAY-021`) still alerts on a Xero total below the ledger. The kept
settle and the allocation write are bank-transfer only and take no cap. The
cap sits in the one shared step (`decideXeroRefundedColumns`), after the
raise-only floor, so a card ledger is neither lowered nor raised past Stripe
(#5289 E).

A card refund Stripe failed later (#4370) is left out of Stripe's figure, and
cash paid back by bank for it is in the ledger, so the cap is what went back:
with its reversal voided in Xero the notes read $190 ($80 failed + $80 bank +
$30), the cap holds the $110 returned. A recount racing a note's void (#4288)
can only raise a card as far as Stripe's refunds back it.

**One floor alert per payment per recount (#5714).** A recount can decide one
payment more than once: its retry, or the spill pass after an anchor whose
figure moves that payment's share. It sends that payment's floor alerts once,
those of its last decision, and none if the last decision found nothing
wrong (`sendLastDecisionFloorAlerts`). **The limit:** the club format is read
when the alerts are sent, at the end of the recount. A failure to read it is
logged and that attempt's alerts are dropped while the recount succeeds;
before #5714 the recount read it at the start, so the failure failed the
event and it was retried. The held-alert sender (`withHeldFloorAlerts`)
already behaves this way, and a later sync of the note decides the payment
again.

Pinned by `xero-credit-note-repairs.test.ts`,
`card-recount-earlier-edit-note.realdb.test.ts`,
`xero-shared-note-counted-once.realdb.test.ts`,
`xero-recount-failed-later-refund.realdb.test.ts`,
`xero-refund-note-stale-live-status.realdb.test.ts`,
`allocation-write-real-rules.test.ts`,
`account-credit-modification-notes.test.ts`,
`xero-booking-edit-settlement.test.ts`,
`xero-repair-known-modification-refund.test.ts`,
`kept-settle-correction-recount.test.ts`,
`retire-unlisted-credit-note-allocations.test.ts`,
`ib-settle-from-cash.realdb.test.ts`,
`voided-modification-note-recount.realdb.test.ts`,
`voided-modification-note-card-recount.realdb.test.ts`,
`card-refund-ledger-never-lowered.realdb.test.ts`,
`bank-transfer-payment-of-invoice.test.ts`,
`xero-refunded-columns.test.ts` and
`kept-settle-queued-cancel.realdb.test.ts`.

### A recount of the rows keeps a counted correction

`INV-PAY-126`, ALP-1068. A correction counted on a bank transfer kept at the
stored figure is on no `PaymentTransaction` row. So `reconcilePaymentAggregates`,
which every writer of those rows ends in, decides a paid bank transfer's total
from the rows and the links together (`readRecountedRefundedTotal`), through the
same two steps the inbound recount takes (`decideLinkedRefundedTotalCents`,
`decideXeroRefundedColumns`). $300 kept with a $100 correction still reads $100
refunded after an edit asks for $50 more on a card. The total no longer depends
on whether a row writer or a note's sync ran last.

| The note | What the recount counts |
| --- | --- |
| Voided, or taken off the invoice | Nothing. |
| Its amount on the invoice cut | The new amount. |
| The payment's own refund note | Nothing more: the rows already carry it. |
| Split over two bookings' invoices | All of it on its edit's payment. The other payment holds only a leftover, which moves at its own next recount or note sync. |

A card payment, and a transfer not yet paid, keep the sum of the rows and read no
link. A payment with no live note link makes one read and stops. The recount
sends no floor alert, logs no floor warning and writes no officer marker: the
note's own sync does all three.

**Once the booking is cancelled** no correction is added beside the rows, because
it is on them by then. The total is the rows, or what the links count in all
where that is higher: $300 of notes on $250 of rows is $300. Five writers put it
on the rows, each in the transaction that leaves, or finds, the booking
cancelled:

- the paid cancel;
- the group cancel's refund of a child booking;
- the cancel of a transfer already refunded in full, which gives nothing back
  but would otherwise let the total fall and offer the correction for refund;
- cash settled for an organisation's booking already cancelled, beside the
  hand-back task it raises;
- cash settled for an organisation's booking whose beds are gone, which that
  settle cancels.

The last two are one rule, `handBackOrganisationLateCash` (ALP-1111): the same
hand-back task and, only where the booking's charge is already in the money
journal, the same refund debt. Neither gives account credit or queues an
account-credit note, because an organisation has no account to hold it. They
put on the rows only what fits beside the cash to be handed back, so recording
the hand-back is never refused because of it. When Xero says cash arrived but not
how much, the task is for the receipt less the invoice corrections: $200 where a
$300 invoice was corrected by $100. A member's account credit is sized the same
way (`lateCashCents`, ALP-1117). That takes off the larger of what the invoice
lists and what the app has stored, never both, because they are usually two
readings of the same notes. An invoice that carries several payments lists no
share for each, so only the stored figure counts there. **With no cash figure
from Xero the amount is only an estimate**, and can be too high or too low: for
example when the price was raised before the invoice was made, or when part of a
correction sits on another booking's invoice. That is why the task and the alert
say nobody has read that figure and tell the officer to check the bank statement
before anyone pays or closes it, as they do when only part of the cash could be
read. If nothing arrived, the task is dismissed as money that never arrived. If a
different amount arrived, the task is dismissed as raised in error and
the credit note is raised by hand. **When Xero later gives the cash in full**,
anything above what the task was raised for is owed by a task of its own, for a
member's credit too (`INV-PAY-025`). The figure a task was raised for, the first
or a later one, counts as dealt with even if the task was dismissed. So once a
wrong amount in Xero has been corrected and its task dismissed as raised in
error, real money up to that amount raises no task, and the finance editors get
one alert to check it. Dismissed as "The money never arrived" instead, the
mistake leaves the records and the real money raises a task of its own
(ALP-1136, `INV-PAY-188`).

**Limits.** Four corrections are never put on the rows: one first counted after
the cancel; one counted when cash is settled for a member's booking that is
cancelled, before or by that settle (the cash becomes account credit and writes
no row); one counted when cash is settled for an organisation's booking already cancelled
whose payment has a part-payment review, open or closed (the cash goes to that
review, so no hand-back task is raised, for that transfer or a later one); and one on a transfer refunded in full
that an earlier release cancelled. A refund on a row, written before or after
the correction was counted, then leaves the total low by at most the correction
until that refund's own note is in Xero. A cancel that rightly credited $200 of
$300 before a $100 correction was read shows $200 refunded, with $100 still
offered, from the moment it commits. Approve no refund appeal on the booking
until the note is there. A correction voided in Xero after it went onto the rows
stays there.

Payments an earlier release left short are put right by their next recount or
note sync, unless the booking was cancelled first:
[the refunded-total audit](../MAINTENANCE.md#audit-refunded-totals-left-short-by-the-old-refund-arithmetic-3640)
lists them. Pinned by `recounted-refunded-total.realdb.test.ts`,
`recounted-refunded-total.test.ts` and `payment-transactions-refunds.test.ts`.

### A void with no proof of capture

`INV-PAY-126`, #3911. The outcome is the owner's (decisions 15 Oct and 11 Nov
2026); the mechanism below is this build's design. When an edit's
credit note is voided in Xero, the recount takes its refund back off the
payment. A bank-transfer payment whose refunded total falls to nothing returns
to SUCCEEDED only when something shows its money arrived
(`unrefundedStatus`): a captured payment record of its own. Two kinds have no
such record, and the recount decides them in one short transaction under
`lock(1)` then the `Payment` row (`decideUnprovenUnrefund`,
[locking guide](../CONCURRENCY_AND_LOCKING.md#a-voided-note-on-a-payment-with-no-proof-of-capture-3911)):

- **A group joiner the organiser paid for** (`organiserSettled`, #3854)
  returns to SUCCEEDED only when the organiser's combined settlement, read
  under those locks, is recorded as paid (`organiserHasPaidSettlement`).
- **A payment with no payment record showing capture** keeps its status: it
  is never marked paid by guess.

Otherwise the refunded figure still follows Xero (within the bank-transfer
floor, `INV-ADDPAY-021`) and the status is left as it is. That is not
neutral: the app goes on treating the booking by the status left. A joiner's
refunded status still reads as captured (`paymentShowsCaptureEvidence`). Left
PARTIALLY_REFUNDED, a cancellation counts the full amount as paid and owes it
back; left REFUNDED, the paid cancel path refuses it
(`paymentEligibleForPaidCancelPath` admits only SUCCEEDED and
PARTIALLY_REFUNDED), so a cancellation keeps the status and gives nothing
back. A payment with no record reads as never paid. The alert says whichever
applies. An officer is alerted once per episode: the first time, a critical
`xero` audit row (`xero.payment.paid-status-unconfirmed`) is written under the
`Payment` row lock in the same transaction, carrying the payment's
`updatedAt` as the locks hold it, and the email goes after the commit. A
later recount that finds the payment unwritten since finds the row and sends
nothing. Once anything writes the payment again (an officer's correction by
hand, a later edit's note folded in), a later void that leaves it is a new
episode and alerts again. The row is the record an officer can always find,
since the email shares the one-an-hour limit of every Xero alert. A held
payment re-enters the locked decision on every later recount (its refunded
status with nothing refunded asks for SUCCEEDED again), writing nothing:

| Alert type | When | What the officer does |
| --- | --- | --- |
| `bank-transfer-paid-status-unconfirmed` | A voided note took the last refund off a joiner whose combined payment is not paid, or off a payment with no record showing capture. The message names the payment, the booking and the note, and says how the app treats the booking meanwhile. | For a joiner, do not cancel or refund the booking before checking the bank for the organiser's transfer; for a payment with no record, check the bank for the booking's transfer. Then correct the payment by hand. |

The writers that hold only `Payment` rows (the note's status write, its
allocation writes and removals, and the outbound completion of a note's own
allocation) cannot take `lock(1)` after them, so they write the figure, leave
the status, and hand the payment to a recount after their commit: the sync's
own recount, live reading or not, or for the outbound completion a recount
with no note of its own. A card payment is never un-refunded here (F5).
Pinned by `xero-credit-note-repairs.test.ts`, `xero-refunded-columns.test.ts`,
`retire-unlisted-credit-note-allocations.test.ts`,
`modification-note-status-write.test.ts`,
`xero-payment-first-completion.test.ts` and
`voided-note-unproven-unrefund.realdb.test.ts`.

### Shared credit notes

`INV-PAY-126`, #5466 (`shared-note-owner.ts`). A payment counts a note
directly, through its own refund or account-credit row, and an edit's note
(one with an active `MODIFICATION_CREDIT_NOTE` link) by its allocations.
Before #5466 that was counted once per payment, so a note with a row on
payment A and an allocation to payment B's invoice counted on both. One
payment holds one booking, so A and B are two bookings.

**The rule (owner decision, 30 Dec 2026; #5466).** The note is the money of the
booking it was raised for, whether that booking was paid by card or by bank
transfer. Booking A paid $400 and an edit takes $50 off it, so A costs $350 and
Xero holds a $50 credit note for A. The treasurer puts it towards booking B's
$400 invoice, so B's member pays $350 and the club has taken $750. Cancelled
with full refunds, A gives back $350 and B $400, whichever goes first and when
only one goes. The limits are at the end of this section.

- **D1: an edit's note belongs to the booking it was raised for.** Only that
  booking's payment, the anchor, counts it: by its own row if it has a
  counting one, else by every allocation of the note, to its own invoice or to
  another payment's. A row or an allocation on any other payment never counts
  it. So which payments hold rows no longer moves the note: a treasurer's hand
  allocation of A's edit note to B's invoice is A's refund, before and after a
  pointer backfill or the nightly cleanup touches A's row. An allocation to an
  older invoice of A's own booking counts nowhere, as before (#5289 C). One to
  an older invoice another payment B, bank or card, is still linked to but no
  longer decides with counts on A (the $50 paid B's bill all the same), and
  the note's sync recounts A for it. **The limit:** what A cannot show of such a note spills
  nowhere, because B's recount reads only B's own invoice: bank A refunded in
  full with its $50 note on B's older invoice reads $400, and B reads $0.
- **D2: only what the anchor has already given back counts where the note was
  spent.** Those cents, and only those, count on the payments whose invoices the
  note was allocated to: note by note in id order, then in invoice order, each
  up to its allocation. What they are depends on how the anchor was paid.
  - **Card** (`cardAnchorOverflowCents`): the shared cents above what the anchor
    still holds for its notes (`readCardAnchorHeldCents`). Held is what A paid,
    less what has gone back, less what is owed or kept at its price, less what
    the policy kept of A's price cuts, which each edit records
    (`bookingEditPolicyKeptCents`). While A is
    live that is the cancellation's own figure for what it would keep beyond its
    policy, so money promised back by hand and card refunds still owed are not
    held: with no credit and nothing owed it is
    paid - returned - (price + change fee). A paid $400, now $350, nothing back:
    $50 held, so B counts nothing. $20 back leaves B counting $20, and $50 back
    leaves B counting all $50. Once A is cancelled it is what its CANCELLED event
    recorded as kept beyond the policy, never more than A has left: A cancelled
    at 50% with the $50 already back keeps $175 under its policy and holds
    nothing for the note, so B still gives back $350. A cut by $50 at 50%: $25
    goes back, the club keeps $25 and the note is $25. With that $25 back on the
    card nothing is held, so B, whose member paid $375, gives back $375. Where it
    never went back, B gives back $400. What has gone back is
    `organiserChildRefundedCents`, the one answer the cancellations and the card
    cap use: the larger of the payment's stored total and its refund rows, so
    one refund is never counted twice, plus all that lost card disputes took from
    A, once: the part an open hand-back has still to give up to the loss is
    counted there, as owed, and not again (`lostToDisputesCents`). So is the part
    lost on a charge that still owes a card refund, or is a duplicate to go back:
    Stripe refunds nothing on a lost charge. A refund owed on another of A's
    charges still goes out in full, so it takes none of the loss
    (`lossWithinOwedCardRefundsCents`). A loss comes off
    A's own price first, then off what the club kept of A's price cuts, and off the
    note's money last, whether A is cancelled yet or not. So B gives back the same
    whichever goes first, and A's cancellation recounts nothing. One case differs:
    A paid partly with credit and cancelled at less than 100%, in the limits below.
    Up to $350 lost:
    the $50 is still held and B gives back $400. $370 lost: $30 is held, B gives
    back $380. All $400 lost: nothing is held, B gives back $350. Each way $750 goes
    out once A is cancelled too. That A's own refunded total cannot show
    the note, because Stripe refunded nothing for it, moves nothing and claims
    nothing: A still reads what it gave back.
  - **Bank transfer**: what the anchor's clamp and floor leave out, as before.
    Bank A paid $400 and was refunded $400 under its refund note, and its $50
    edit note paid $50 of B's invoice: A's links read $450, its clamp keeps
    $400, and B counts $50.

  **No pair gives back more than came in**, outside the limits below. The $350 and $400 are for a $50 that
  has not gone back yet. Where the $50 already went back on A's card, B gives
  back $350: $50, $350 and $350 are the $750 the club took, whichever booking is
  cancelled first. That is the usual shape of a card booking cut before release
  0.14.0 (#3993), when the app refunded the card and raised a note as well.
- **Any other note** (not an edit's, or one whose anchors name two bookings or
  a booking with no payment): every payment with a counting row counts it,
  and then no allocation does; with no counting row, each allocation counts
  where it lands. The census of 2 Dec 2026 found no writer that makes either
  shape: the modification-note writer links one note to one booking, and a
  booking's payment is never deleted (`onDelete: Restrict`, no code path); a
  group joiner paid by bank transfer gets no edit note, and one paid by card
  has its own payment and invoice. A row on another booking's edit note comes
  only from a hand edit.

**Whether a payment's rows count a note** is one test, `countedNoteRowsCents`,
read by both the links' decision and the recount's note being synced: the
refund row first, active, no row VOIDED/DELETED, at the first row's amount. A
refund row turned off beside an active account-credit row counts nothing, in
either.

**After a row changes.** Under D1 a row turning on or off changes only its
anchor's own figure, and through D2 what that anchor spills. The resolve
withdrawal, the nightly canonical-link cleanup and the Stripe refund-note link
repair recount the payments the note reaches after their commit
(`recountPaymentsSharingNote`; the Stripe repair for each edit note of the
repaired payment's booking), and report a recount that did not settle in their
result. A writer that records money going back on a card payment, a lost dispute
included, recounts the payments its notes reach after its commit (`recountAfterCardReturn`), never the
card payment itself, so a refund made in Stripe's dashboard reaches B at once.
Any recount of an anchor then recounts the payments its notes spill into. Writers
that change an anchor without a recount (a refund note recorded, a link backfill,
an edit of its price) leave those payments at their figure until the anchor's
next recount, as they
leave the anchor. See `docs/CONCURRENCY_AND_LOCKING.md`.

**Stated limits.**

- A cancellation's account-credit note with a stale link from before #4712 on
  a second payment (one it was spent on, not raised for) still counts on both,
  as on main: it is not an edit's note. The one-off that retired such a link
  served only the upgrade to `v0.14.0` and remains in the tags the note names
  ([`MAINTENANCE.md`](../MAINTENANCE.md#retire-account-credit-note-links-written-on-bookings-a-credit-was-applied-to-4712)).
- **The anchor is decided outside any lock.** The writers that decide a
  bank-transfer recipient B under B's `Payment` row never lock the anchor A;
  the sync's recount decides A just after their commit. A cancellation of A
  that commits in between refunds from A's figure before the change: bank A
  paid $400 and its $50 edit note is newly allocated to B's invoice, so A
  still reads $0 and is refunded $400, not $350; a removed allocation does the
  reverse ($350, not $400). The window is that sync's few milliseconds, or, if
  its recount fails, until the event's retry, which decides A from the stored
  links. Refunded cash is not taken back, and nothing alerts today: A ends at
  $400 with only a log warning, or at $350 on a cancelled $400 booking with no
  alert and no line in the owner report; only the bank statement against Xero
  shows it. [#5685](https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/5685)
  closes the window. See
  [the locking guide](../CONCURRENCY_AND_LOCKING.md#a-shared-edit-notes-recount-after-a-direct-row-changes-lock-free-5466).
- **A edited or paid extra after its note reached B.** Neither recounts B, which
  follows at the next Xero sync of a credit note that names A. A was cut to $350,
  its note paid B, and A was then raised to $400 with the extra $50 unpaid: B
  cancelled first, before that sync, gives back $400 and then A $400, $800 of the
  $750 that came in. Raised before the note reached B, B gives back $350: $750.
  The other way, A's extra $50 paid after B was held at $350 leaves B $50 short
  until that sync.
- **$50 refunded on A's card after B is finished.** B cancelled first gave back
  $400, rightly then. Refund $50 on A's card afterwards, and cancel A at $350:
  $800 out of $750. Nothing can be taken back from a finished cancellation; the
  owner report lists the note under CHECK. Refunded or approved before B is
  cancelled, B gives back $350.
- **More than one recipient.** A cut twice to $300, one $50 note on B and one on
  C, came to $1,100 with A's $400. B is cancelled and gives back $400; $50 then
  goes back on A's card. The $50 counts by note order, so where B's note comes
  first it lands on B, which is finished, and C gives back $400 and A $300: $1,150
  out. Each of B and C balances with A; the three together do not.
- **A cancellation of A with no record of what it kept.** A member's or officer's
  paid cancellation commits one (#3639). The organiser's cancel of a whole group
  writes none for its joiners, and an old version could lose one. Where a joiner's
  own refund was cut to what its payment still held, the record keeps the policy's
  figure, and the difference reads as held. With none, all A has not given back reads
  as held for the note. A cancelled at 50% with the $50 already back gives $175
  and keeps $175; B then gives back $400 and its member is $50 ahead: $625 out of
  $750.
- **The note's own cut still to be paid back by hand.** Where a dispute held A's
  card, or Stripe has no record of it, the treasurer pays the cut's $50 by hand.
  Until that task is completed the note is no refund yet (#4315), so B counts
  nothing: B cancelled first gives back $400, the $50 is paid, and A gives back
  $350, $800 out of $750. Once the task is completed B counts the $50 at once.
  Complete it before cancelling B, or dismiss it if the $50 is not to be paid.
  Dismissed because a lost dispute already gave the cardholder the $50, the note
  still counts nowhere, so B gives back $400 and $800 goes out.
- **More than A's own price lost after B is finished.** B cancelled first gave
  back $400, rightly then, and nothing can be taken back from a finished
  cancellation. A loss of up to $350 then comes off A's own refund and $750 goes
  out. Above that it does not fit: $770 goes out at $370 lost, $800 at $400. A
  dispute still open counts nothing, so wait for its result before cancelling B.
- **Money already paid back by hand, and then the whole card lost.** A paid $400
  by card, a second $50 cut was paid by hand, and all $400 is then lost. A alone
  has cost the club $450, so $800 goes out even with B at $350.
- **A paid partly with credit, its card lost, and cancelled at less than 100%.** A
  paid $300 by card and $100 credit, a second $50 cut was paid by hand, all $300 is
  lost, and A is cancelled at 50%. The $25 of credit that cancellation keeps covers
  $25 of the loss, so B gives back $375 once A is cancelled, as B's own
  cancellation recounts first (ALP-1230). If B went first it gives back $350: $725
  out of $750, $25 short for B's member. It never pays out more than came in.
  Cancel A before B.
- **Part of a card dispute lost, and A never cancelled.** $20 lost leaves B its
  full $400. A's member has had the $20 from the bank and still has the booking,
  so the $20 is between the club and A's member. The app does not ask for it.
- **A group organiser's disputed card payment.** It is one payment for several
  bookings, and its dispute names no joiner's payment, so none of it counts on a
  joiner's booking A. Before cancelling B, check the organiser's payment.
- **Money the club kept that no edit recorded.** Held money is not matched to its
  reason. What an edit's policy kept is recorded and comes off, but a later cut's
  refund by hand that was dismissed, or an edit review's own decision to return
  less, is not. A $400, the note's $50 already back, then such a $50 kept: B gives
  back $400 where $350 is right, no more than came in, but the club's $50 has gone
  to B's member. The same holds for a refund made after A was cancelled at a tier
  that kept part of its price: it is taken as part of what the policy kept.
- **A kept share the club gave back later.** What an edit's policy kept comes off
  whether or not the club has since refunded it. If A has another note whose money
  is still held, B can then give back too little, by at most that share.
- **Removing the note from B's invoice is no remedy alone.** B's payment stays at
  $400 though its member paid $350, so B then gives back $400. It is right only
  once B's member has paid the $50 that removing it leaves owing.
- **A bank-transfer booking A paid partly with account credit.** Its clamp reads
  what it paid by bank alone. A cost $400, $300 by bank and $100 from credit, and
  was cut to $350: once its $300 has gone back the $50 counts on B, which gives
  back $350, not $400. Unchanged by this rule; a card A reads its credit too.
- **An old group joiner's returns can read low.** `organiserChildRefundedCents`
  takes the larger of two records. A joiner from before #3653 whose payment
  holds one refund and whose refund rows hold a different one reads only the
  larger, so B's share could read low. That is the helper's own limit, and every
  cancellation of such a joiner already has it.
- **A card recipient B** shows no more than Stripe refunded on it, so its total
  can hide a share, and it is never lowered from Xero, so one that showed a
  share keeps it after the allocation goes. A card is charged the booking's
  whole price before its invoice is raised, so a note on a card booking's
  invoice does not lower what its member paid.
- Stored totals the rule changes move at each payment's next recount;
  `scripts/xero-shared-note-owner-report.ts` lists them with each rule's
  figure, before or after that
  ([runbook](../MAINTENANCE.md#list-the-refunded-totals-the-shared-note-rule-changes-5466)).

Pinned by `xero-shared-note-counted-once.realdb.test.ts`,
`shared-note-cancellation.realdb.test.ts` (the real preview and cancellation)
and `xero-credit-note-repairs.test.ts`.

## Flow 3 — Repair and hardening

Reconciliation heals what Xero tells us about; repair audits what we *should*
have told Xero. `runBookingXeroRepair` cross-checks bookings, payments,
modifications, the operation ledger, and object links, then plans and
(optionally) applies corrective actions — almost all of which are just new
outbox operations, so Flow 1 idempotency applies.

```mermaid
sequenceDiagram
    autonumber
    participant OP as Operator
    participant CLI as scripts/xero-booking-repair.ts<br/>(--dry-run / --apply / --booking / --from --to)
    participant REP as xero-booking-repair
    participant DB as Postgres
    participant OB as Outbox + retry workers

    OP->>CLI: run scoped repair
    CLI->>REP: runBookingXeroRepair(scope, {apply})
    REP->>DB: loadAuditData: bookings + payments +<br/>modifications + XeroSyncOperations + XeroObjectLinks
    REP->>REP: classify findings (15 codes:<br/>MISSING_PRIMARY_INVOICE, STALE_PRIMARY_INVOICE_DETAILS,<br/>CANCELLED_BOOKING_OPEN_INVOICE, XERO_AMOUNT_MISMATCH,<br/>BLOCKED_BY_XERO_OPERATION, ...)
    REP->>REP: plan actions (15 types; safe-to-auto-apply flag:<br/>QUEUE_* invoice/credit-note ops, REQUEUE_XERO_OPERATION,<br/>SYNC_*_LINK/FIELD, MARK_MANUAL_REVIEW)
    opt --apply
        loop up to 3 passes
            REP->>DB: apply safe actions (enqueue outbox ops,<br/>requeue failed ops, fix links/fields)
            REP->>OB: processQueuedXeroOutboxOperations +<br/>processQueuedXeroOperationRetries
            OB->>DB: execute, update ledger
            REP->>DB: re-audit; stop when clean
        end
    end
    REP-->>CLI: pass reports + human summary
```

**A repaired price-increase invoice follows the edit's own request (#4413).**
Repair does not inherit the outbox default that records a Stripe payment.
`planSupplementaryInvoicePayment` (`xero-booking-repair-payments.ts`) uses the
same unpaid-versus-card decision a live edit uses
(`xero-booking-edit-settlement.ts`). An outstanding card ask parks the invoice
`WAITING_PAYMENT` on that request's PaymentIntent. A captured request that
covers the invoice records the payment. A bank transfer, or an edit with no
card request attributed to it, is raised unpaid (`recordPayment: false`). An
open intent-mint recovery, or a capture short of the invoice, is left for a
person. The request is the edit's own: a review charge for a review-priced
edit, and for an ordinary edit the newest Stripe additional request
`captureChangeId` attributes to it. The booking's paid status, the legacy
additional-payment mirror, and a capture that names no edit are not evidence
this invoice was paid. A capture its own receipt records is still raised
unpaid (`INV-PAY-139`). An action that omits the payment answer is raised
unpaid, never by the outbox's paid default. After enqueue, a card captured
during the sweep is released by the live release, once, and only when that
capture covers the ask. A waiting invoice whose ask a later request already
carries is moved onto that request after the enqueue, holding nothing, the
same way a live edit does (`INV-PAY-140`).

**An operation resolved in Xero is done (#3635, `INV-INT-025`).** The
operations panel's **Resolve** records that an officer fixed a failed or
partial operation by hand in Xero. It leaves the row `FAILED`/`PARTIAL` and
replayable, so status alone would still read it as live; every reader asks
`isResolvedInXero` (`xero-operation-resolution.ts`) or its query-side spelling
on `manuallyResolvedAt`.

- **Retries.** The retry helper refuses the row before anything else. Manual
  retry and requeue answer 409, and a retry queued before the resolve is closed
  `CANCELLED` by the drain, not run - also when its claim loses to a resolve,
  which throws the resolved error rather than "claimed by another retry".
- **Enqueues.** A new row does not carry the old row's mark, so the enqueues
  are fenced too (`xero-resolved-in-xero-fences.ts`). A resolved refund-note
  create counts its RECORDED amount as covered
  (`readResolvedRefundCreditNoteCoverage`, read by the same
  `parsePaymentCreditNoteRetryInput` the retry replays with): never a
  per-payment block, so a later refund beyond it gets its own note, sized from
  the same coverage, and the hand-made note is never covered twice. A resolved
  row whose note a link records VOIDED or DELETED covers nothing (#4250,
  `refundNoteIdSets(...).cancelled`, read in the same query as the live
  notes): Xero no longer holds that note. Its id is still
  reported, but never its key: a fresh note's key can equal it when the note
  executed at another watermark than it was queued at. Its amount is never
  read. The gap the void re-opens waits for an officer, even where the note was
  resolved in Xero: see "Voided card refund notes (#6010)" below. A row's coverage is
  its own, live note, and never a refund request's (#4265, owner decision
  26 Oct 2026; `countsTowardRefundNoteCoverage`, read by this reader and by
  `sumRefundCreditNoteCoverageOfRowsCents`): a refund request's note answers
  the request (`INV-PAY-118`), and a row closed as covered by another refund's
  note (`coveredByExistingNote`, #4258) raised none of its own. Such a row
  covers nothing, live or voided, and its amount is never read; its key and id
  are still reported, so the request's own fence holds. Once Xero voids the
  request's note, its row reports the id but no key (#4391), so the fresh note
  a person asks for is not taken for it. A resolved row whose
  amount cannot be read, unless its note is voided or deleted (#4250), makes
  the enqueue refuse loudly (error log, "raise it by hand"). `readRefundCreditNoteGap` is the one reader of the gap
  for the self-heal list and the booking page, which ask the same payments
  (`REFUND_NOTE_GAP_PAYMENT_WHERE` / `isRefundNoteGapPayment`, whether or not
  the payment already names a refund note) and read the answer through
  `refundNoteGapStanding` (`xero-refund-note-gap-standing.ts`). For a payment
  with no note-eligible cash (`INV-PAY-050`, `INV-PAY-110`) the reader still
  reports the amount resolved by hand that can be read, with no cash, coverage
  or gap: the list and the self-heal leave that payment out as before (#2902),
  and the booking page says the note was resolved by hand and that none is
  owed, never "raise it by hand". A resolved row whose amount cannot be read
  adds nothing to that amount, so the page shows nothing for it; the hardening
  report (`xero-hardening-report.ts`) names it. No new booking invoice is queued
  while the payment's latest invoice create is resolved, and the
  missing-invoices list behind **Queue all** leaves those out. Single-booking
  force-sync is the one override: it passes `overrideResolvedInXero`, and its
  audit row names the operation whose mark it overrode.
- **A late success still lands (#4374, `INV-INT-029`).** A caller sharing the
  row (#1354) whose own Xero call succeeds after the mark still records its
  success: the status-guarded write lands on the resolved FAILED or PARTIAL
  row, leaves the mark as it finds it, and records its links, which are real
  Xero objects. The row is read back in the same transaction, under the
  write's row lock. When it is SUCCEEDED and `isResolvedInXero`, a warning is logged and the officers get one **Xero Sync
  Error** alert per operation (`XERO_SUCCESS_AFTER_RESOLUTION`,
  `sendAdminAlertOnceEver`, key
  `xero-success-after-resolution:<operation id>`), after commit and outside
  any transaction (`xero-success-after-resolution-alert.ts`). A success that
  recorded no object still alerts: an applied-credit run allocates through
  child operations, and a deallocation changes Xero without recording one.
  - **What it says.** On an officer's mark: Xero may hold the item twice, or
    the late call may have found and used the officer's own document by its
    reference, so check Xero before voiding. On a row the app closed because
    its credit note was spent outside the app (#4219,
    `isClosedByCreditSpentOutsideApp`): the credit ledger and Xero may now
    disagree. It never says the
    mark stays: the resolve route withdraws a mark it has just written when a
    retry overlaps it.
  - **Injected transactions.** A caller that hands `completeXeroSyncOperation`
    its own transaction (`store`) gets the alert back as `deferredPostCommit`
    and runs it after its commit; a rollback sends nothing. The member-contact
    completions do this; the only other such caller writes CANCELLED.
    `xero-success-after-resolution-alert.test.ts` pins the callers, and fails
    on an options argument it cannot read as text.
  - **Limit: no retry of its own.** If the send throws before reaching
    anyone, its claim write throws, or nobody can receive it,
    `sendAdminAlertOnceEver` gives the claim back (#4696) or defers it, but
    nothing calls again unless another success lands
    on the row. The logged warning is then the only trace.
- **A refund note resolved by hand names its note (#4421, owner decision
  26 Oct 2026, `INV-INT-028`).** On a FAILED payment refund-note create that
  names no note of its own and counts as its own refund's
  (`refundNoteResolveShape`, `xero-resolve-refund-note.ts`, built on the row
  constants the coverage reader above queries with, `REFUND_NOTE_CREATE_ROW`),
  Resolve asks for the number of the credit note the officer made in Xero. The
  list route sends whether it asks, for what amount, and why a row will be
  refused (`resolveCreditNotePrompt`), and the panel's dialog stays open while
  the route checks. The route checks the note with the hand-made answer's own
  `verifyHandMadeRefundNote` before any transaction - approved or paid, a sales
  credit note for the booking's contact (the invoice the note names, else the
  payment's, else the owner's), allocated to no other invoice, in the refund's
  currency and exactly the row's recorded amount. The currency (ALP-1123,
  `refuseHandMadeDocumentInAnotherCurrency`, shared by every hand-made credit
  note and reversal invoice) is that invoice's; only with no invoice is it the
  connected organisation's base currency, and never the club's own setting,
  which may differ from Xero. That organisation is read live, not from the
  12-hour cache, which another process's reconnect does not clear. When either
  currency is missing or not a code, or the organisation cannot be read (logged),
  that one check is skipped. Then, in one transaction under `lock(1)` and the
  Payment row, it re-reads the row and refuses with a 409, writing nothing,
  when a retry of the row ran since the route read it (`findRetryRunningOrSince`:
  a FAILED refund note's retry runs on its own REQUEUE row and never claims the
  original), when a run already raised the row's note at any time
  (`findSupersedingRefundNoteRun`: its retry, or a create on the payment with
  the same correlation key, SUCCEEDED or PARTIAL - the original stays FAILED
  naming no note, and the failure overview calls it repaired; also asked before
  the Xero check and shown by the list), when a live copy of the note is queued
  (`findQueuedLiveCopy`, asked again under the locks), or another credit-note
  create row or any link records the note;
  the status-guarded claim (FAILED, unresolved, no note) writes the mark with
  the note's id and number, and the answer's own link writer
  (`writeHandMadeRefundNoteLink`) the payment's live per-refund
  `REFUND_CREDIT_NOTE` link naming the row (`resolvedOperationId`). After the
  commit the note is read once more (`reconcileHandMadeNoteAfterRecording`).
  With the link, the inbound sync marks the note voided if Xero voids it, the
  resolved row then covers nothing (#4250's rule) and the voided-note readers
  take over: a bank transfer's nightly follow-up undoes the refund and asks
  once, a card refund waits for an officer (#6010). While it is live, the link counts
  the note and the row adds nothing, so it is counted once, and the #4162
  answer's guard refuses it. A mark withdrawn for a running retry retires its
  link under the same locks and is audited; a withdrawal that fails leaves the
  mark and the live link while the retry may raise its own note, so it raises a
  `refund-ledger-divergence` alert naming the operation and the note. Only that
  row's later resolve takes a retired link back. Refused, and every refusal of
  a resolve that offered or needed a number audited with the number tried and
  the status, whichever check refused it: a number for a row that takes none,
  a PARTIAL refund-note row naming no note (it would count as covered with no
  note on record), and a FAILED one whose amount cannot be read - Retry refuses
  that one too, so the officer marks it non-replayable (which stops re-runs,
  not the listing) and asks the treasurer. A refund request's note (#4391), a row that already names its note
  and every other row resolve as before. Legacy: a row resolved before #4421
  names no note and stays so - nothing can backfill a number nobody recorded.
- **A failed card refund's reversal resolved by hand says whether its invoice was
  made (ALP-1102, `INV-INT-054`).** The failed refund's credit note stops
  covering the payment's other refunds only once its reversal is linked, and a
  row resolved by hand is never run again. So Resolve asks for the number of the
  invoice made in Xero, or that none was made
  (`resolveReversalInvoice`, `xero-resolve-reversal-invoice.ts`).
  - *Its number* is checked in Xero before any transaction, then linked with the
    worker's own role and metadata, so every reader of cover, and a later void,
    treats it as the worker's.
  - *None was made* is kept on the row (`noReversalInvoiceMade` in its response
    payload). The credit note still stands in Xero and goes on counting, so no
    second note is raised beside it.
  - *Neither*, on a row resolved by an older release: the reversal counts as
    still on its way (`readPendingCardRefundReversalCents`), the row stays on the
    active failure list and in the health counts (`failuresToActOnWhere`), and no
    voided card refund note on the payment can be answered until an officer says.

  Either answer carries the row's `updatedAt` as the officer saw it, and is
  refused if the row has changed since: it may name a late invoice by then.

  With a $50 note voided and a $30 refund failed after its own note, the two
  answers leave Xero holding the same $80 the member was paid:

  | Said | Asked about the voided $50 note | Xero ends with |
  | --- | --- | --- |
  | The $30 reversal was made | $50 | $30 note, less the $30 reversal, a $30 bank note and a $50 new note |
  | None was made | $20 | the $30 note, a $30 bank note and a $20 new note |

  A number can come after an officer answered about the voided note at $20. In
  the same transaction `askAgainForReturnedMoney`
  (`card-refund-void-settle.ts`) asks again about the $30 it uncovered, and
  nothing raises it by itself. The invoice is read once more after the commit, so
  a void that landed in between retires its link.

  *A reversal voided in Xero and made again (ALP-1160).* The app never raises it
  again. Once every reversal invoice on record for the close is voided or
  deleted, by the status its link recorded (`readReversalStandingByClose`), the
  operations list offers "Record its replacement"
  (`replaceReversalInvoiceAmountCents`), on a FAILED, PARTIAL or SUCCEEDED row,
  resolved or not: the app may have made the voided one itself. It takes a number
  only, checked and linked as above. With $50 and $30 card refunds noted, the $30
  failed and paid by bank, and its reversal voided:

  | The voided $30 reversal | Xero | The app | The next $30 card refund |
  | --- | --- | --- | --- |
  | Made again and not recorded | $80 | $110 | gets no note, so Xero ends $30 short |
  | Made again and recorded | $80 | $80 | gets its $30 note |
  | Not made again | $110 | $110 | gets no note: the $30 note covers it, and Xero is right again |

  Until such a refund, a reversal voided and not made again leaves Xero
  over-credited by $30 against the $80 paid back, and its Stripe account $30
  short. The button's notice, the refusal of "none was made" and the alert all
  say to make a new one and record it, or to ask the treasurer
  (`NO_LIVE_REVERSAL_ADVICE`). Making one is right after such a refund too: it
  uncovers that refund, whose own note is then raised. It is wrong where the
  failed refund's own $30 note was voided too: Xero and the app then both read
  $80, which is right, and a new $30 invoice would leave $50. So each of those
  texts says to make none there.

  A finished or part-finished row keeps the voided invoice as its own, so the
  list names the live one beside it, "Replaced by INV-2"
  (`reversalReplacedByInvoiceNumber`, read from the links). A row that finished
  naming none, its invoice voided before the receipt, shows it too.

  A FAILED or PARTIAL row is marked resolved, so no Retry puts a second Stripe
  receipt on the officer's invoice; a SUCCEEDED one keeps its status, its own
  invoice and no mark, as nothing can run it again. The officer records that
  receipt in Xero. A void the app has not heard of leaves the button hidden and
  another number refused: a missed notice is replayed under Inbound Events. The
  inbound recount counts the failure once (`readCardRefundReversalCentsByPayment`,
  "raised", the largest link for each close). No alert is sent for a voided
  reversal nobody replaces. While one made again is not recorded, the
  reconciliation report can list the payment under "Stripe refund coverage above
  the refunded total". While the job offers "Record its replacement" and the failed
  refund's note is live, that comes first: voiding a note there would leave Xero
  short. Once no job offers it, a note still listed is a duplicate to void.

  The app's own run can stall in Xero past the stale reset, or past "Mark
  failed", and come back with its invoice after the row was resolved.
  `recordCreatedReversalInvoice` (`xero-reversal-invoice-record.ts`) never links
  that invoice over an officer's answer: two would reverse one refund twice.
  After a number, the officer's invoice stands; if every one on record was voided
  since, the alert says how to record the run's as the replacement. After "none was made", that
  answer is taken back and the row asks again, naming the invoice. The officers
  are alerted and an audit row is written, as for a late credit note
  (`traceLateXeroObject`), and the queue counts the run as skipped. Neither is
  certain: both come after the commit, so a crash in between loses them, and with
  them the only report of a second invoice (the limits are in
  [the locking guide](../CONCURRENCY_AND_LOCKING.md#resolve-by-hand-says-whether-a-reversal-invoice-was-made-alp-1102)).

  *An invoice Xero made that the app did not record* (`INV-INT-055`) is named on
  its row under the code `REVERSAL_INVOICE_UNRECORDED`, by its Xero id and link
  and never its number, which the redactor would blank along with the whole
  message. The panel explains that code by its own words, links to the invoice,
  and offers no Retry. The officer gives its number, or voids it in Xero and says
  none was made. The app reads it in Xero before taking "none was made" or another
  number, and refuses while it is live or cannot be read; not where it is on
  record as another failed refund's reversal, which is rightly live. Giving the
  number links the invoice, but the app never makes the Stripe receipt against an
  invoice an officer gave, so they record that payment in Xero.
- **A stalled create never overwrites the officer's note (#4426,
  `INV-INT-028`, `INV-INT-029`).** A create can stall in Xero past the stale
  threshold, be marked failed, and be resolved by hand recording the note the
  officer made while its own call is still waiting. When Xero then answers,
  the create records its note through `recordCreatedRefundNote`
  (`xero-refund-note-record.ts`): one transaction taking the Payment row
  (#4656), then a status-guarded `updateMany` claiming the row and writing its
  note, then the freshness check (#4656, below), the payment's pointer (only
  when the note takes it) and the link. The claim refuses only
  a row whose resolve RECORDED a note (`manuallyResolvedAt` set and
  `xeroObjectId` set); a lost claim rolls the whole record back, so the row
  keeps the officer's note, no link names the late one and the pointer is
  untouched, and the create returns without settling or completing, so no
  refund payment is recorded against the late note in Xero. Then, none of it
  able to throw into the create:
  - a warning naming the late note (operation, id, number, amount, booking) is
    logged first;
  - **the same note** - Xero committed the note, its answer was lost, and the
    officer found it and resolved with its number - logs at info and nothing
    else: the row already records it. Settling it (its refund payment in Xero)
    is the officer's, as the resolve already assumes: `INV-PAY-111`'s finisher
    skips a row resolved by hand;
  - any other note gets one `xero` audit row
    (`xero.refund_credit_note.late_note_not_recorded`, naming the operation,
    the note's id and number, the amount and the booking), then #4374's
    **Xero Sync Error** alert (`XERO_SUCCESS_AFTER_RESOLUTION`,
    `unrecordedLateSuccessAlert`) naming the late credit note, its amount in
    the club's money format and the booking, and the note the row keeps,
    keyed per late object (`xero-success-after-resolution:<operation id>:<object id>`).
    It asks the officer to check the late note in Xero and that it is not
    recorded on the payment before voiding it; if the resolve was withdrawn
    since, it says so and suggests resolving with the late note's number
    instead.

  Every other row is written as before. A plain resolve (a refund request's
  note, #4391, or any row resolved without a number) records no note, so the
  late note lands, links and settles, and the completion's #4374 alert tells
  the officers. A row marked failed with no resolve is a row no claim holds,
  so the late note lands and the completion closes it SUCCEEDED. The record
  writes no claim token: a refund-note CREATE row is never handed back to
  PENDING in place (its retry runs on its own REQUEUE row), so a later claim
  holding the original RUNNING cannot happen here today. Limits: an alert
  that reaches nobody is not sent again (the audit row and the log remain); a
  process that dies between the rollback and the audit row leaves only the
  warning in the log.
- **The record checks its note under its locks, and outwaits the Payment row's
  holders (#4656, `INV-INT-028`, `INV-ADDPAY-041`).** Three gaps the #4426
  reviews found by reading the code, each checked against it:
  - **Freshness, confirmed and fixed.** `assertFreshRefundNoteFromCreate`
    refuses a note another create row on the payment already records. It ran
    before the record's transaction, under no lock. Two writers record a note
    on a payment's create row: the create's record and "Resolve by hand"
    (`claimResolveRecordingRefundNote`); the completion only repeats the note
    its own record wrote, and the covered-by-an-existing-note branch names a
    note already linked. Two creates answered with one note - a stalled run and
    the retry that sent Xero the same key - could each pass the check before
    the other committed, so both rows named the note and both settled against
    it; a note taking no pointer locked no shared row at all. Now the record
    takes the Payment row first for every note (`lockPaymentForRefundedTotal`),
    claims its own row, and only then asks, on its own transaction: a second
    record of the note queues on the Payment row, reads the first's commit and
    is refused, failing its own row as before. The resolve takes `lock(1)` then
    the same Payment row, so a resolve and a record serialise too, whichever
    commits first. The claim now comes before the check, so a refusal never
    fails a row an officer resolved recording a note: that row's late note is
    traced as #4426 says.
  - **The 5s default, confirmed and fixed.** The record ran on Prisma's
    interactive defaults (2s `maxWait`, 5s `timeout`), while the Payment row's
    longest documented holder runs a 30s transaction: the nightly bank-refund
    void follow-up (`followUpVoidedBankRefundNote`, `{ timeout: 30_000 }`). A
    timeout reached the create's catch, which failed the row -
    and the note Xero had made was recorded nowhere, with no alert. The record
    now runs on `PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS` (`maxWait` 10s, `timeout`
    30s, `payment-transactions.ts`), shared with the inbound recount's claim
    (#4288), which waits on the same row for the same reason. If the record
    still cannot get its locks in time (`isRecordWaitLost`: P2028, P2034 or
    SQLSTATE 40P01 - a deadlock - or 55P03), nothing was written, and the
    create neither settles, completes nor fails the row: it stays RUNNING under
    this run's claim (or FAILED, if Mark failed reached it first), the note is
    logged first, audited once (the same
    `xero.refund_credit_note.late_note_not_recorded` action, `reason:
    "record-wait-lost"`) and alerted once through #4374's alert
    (`traceUnrecordedLateNote`, its log line saying why), naming the note, its
    amount and the booking. A FAILED row written over it would have read as
    "nothing made". The alert and the audit row ask the officer to resolve by
    hand with this note's number - once the row shows as stuck running, Mark
    failed, then Resolve by hand - and not to retry it, nor raise another
    note. A retry is not safe here: in delta mode its Xero key follows the
    watermark and the after-void parts read at run time, and its amount the
    cents still uncovered, which include this unrecorded note. Another note
    recorded on the payment, or a void, before the retry changes that key, and
    Xero raises a second note; how long Xero honours a key is not checked in
    code either.
  - **Never reported as a success.** Whenever this run did not record the
    note, the create throws `RefundNoteNotRecordedError`
    (`xero-refund-note-record.ts`) past its own failure path, so the row stays
    as the record left it. Its outcome says why, and its message says only
    what is true: `record-wait-lost` (recorded nowhere), `resolved-by-hand` (a
    resolve recorded another note), `resolved-with-this-note` (a resolve
    recorded this very note - #4426's commonest case, nothing to do) or
    `recorded-by-another-claim` (another run's RUNNING claim records it and
    finishes it; unreachable today, as a refund-note CREATE row is never
    claimed again in place). The outbox counts the run skipped - never
    succeeded, since this run completed nothing - logging at warn, or at info
    for the two outcomes where the row already records the note. A queued
    retry - which runs the create inline, on a row of its own - fails its
    REQUEUE row on `record-wait-lost` with a message naming the note and the
    row to resolve, never the usual "requeue it" (`describeQueuedRetryFailure`);
    on the other outcomes it closes the REQUEUE row CANCELLED with
    `skipped: "resolved-in-xero-after-run"` (never `"resolved-in-xero"`, which
    says nothing ran), the outcome, and the note under a key that says what it
    is (`resolvedWithCreditNoteId`, `recordedCreditNoteId` or
    `unrecordedCreditNoteId`). Before this, the create returned `""` and the
    REQUEUE row closed SUCCEEDED ("Retried Xero refund credit note creation").
    The inline row still stays RUNNING, as before; while it is younger than
    the stale threshold (`STALE_RUNNING_XERO_OPERATION_MINUTES`, 15 minutes)
    it counts as in flight and holds back every other refund note on the
    payment (`assertNoRefundCreditNoteInFlight`); after that, #4688's stamp
    holds them back (below).
  - **A commit whose answer was lost.** A transaction can commit and still
    answer P2028. The trace's re-read then finds this very note on the row: on
    this run's own claim (not resolved by hand, not RUNNING under another
    claim) the record is its own, and the create settles and completes as for
    any record; on a resolve recording the same note, nothing is alerted and
    nothing settled.
  - **The note is not written to the row, by choice.** Writing the
    unrecorded note's id onto the row alone (no Payment lock) would let the
    #3548 retry leg finish on it instead of minting again, but that leg was
    built for a note the full record wrote: it would link the note with no
    metadata (amount, watermark, per-refund flag, which coverage and the
    one-canonical-note rule read), make it the payment's note without the
    per-refund check, and skip the freshness check above; the trace's re-read
    would also read it as recorded and send no alert. A marker in
    `responsePayload` would need a recovery path of its own. The officer's
    resolve by hand records the note, its link and its amount, checked
    (`INV-INT-028`). #4688's fence keeps this: it stamps a code
    (`lastErrorCode`), never the note, so `xeroObjectId` stays null, the
    repair leg never reads the row as its own note, and the re-read still
    alerts.
  - Limits: a queue of holders longer than 30s in total still runs the wait
    out, and is traced, not recorded; Resolve by hand refuses the RUNNING row
    until Mark failed or Reset stale running clears it; an alert that reaches
    nobody is not sent again.
  - **Later refund notes wait for the resolve (#4688, `INV-INT-035`).** Past
    the stale threshold the row no longer counts as in flight
    (`liveRunningXeroOperationFilter`), and every coverage read leaves the
    unrecorded note out, so a later create - a later Stripe refund's delta, the
    nightly self-heal, Retry all requeueing the original row a retry ran for -
    would size and key itself as if the note did not exist, and Xero could hold
    an extra note before anyone acted. So the record that loses its wait first
    stamps its own row `REFUND_NOTE_UNRECORDED` (`fenceUnrecordedNote`, a
    row-only `updateMany` guarded on this run's claim: its RUNNING claim, or
    the FAILED row Mark failed left under it; never a row resolved by hand or
    one naming a note), naming the note's Xero id in its response payload
    (`unrecordedNoteStampPayload`), then traces the note. While the payment has
    such a row unresolved (`findUnrecordedRefundNoteOperation`, whatever the
    row's status or age) and no live or voided link on the payment records
    that note:
    - every refund-note create, in any mode, waits before it sizes or mints
      (`assertNoUnrecordedRefundNote` in `createXeroCreditNote`; the busy error
      sends an outbox row, or a queued retry's REQUEUE row, back to PENDING
      under `REFUND_NOTE_AWAITING_RESOLVE`, which the outbox scan and the retry
      drain leave out for five minutes at a time
      (`scanSpacesRefundNotesAwaitingResolve`, #4692), so a wait that lasts
      days never takes the head of every oldest-first scan);
    - Retry, Requeue and Retry all refuse the row (`getXeroOperationRetryMeta`)
      and any other refund-note create on the payment that would mint
      (`unrecordedRefundNoteRetryRefusal`, 409 with the row to resolve); Retry
      all lists each as skipped with that reason;
    - the nightly self-heal queues no note for the payment, a close's or a card
      one, and logs why; the payment stays in its alert;
    - (ALP-1198, `INV-INT-058`) the first of these waits, the refusal to other
      refund notes and the self-heal's stop also hold while a refund note Xero
      never answered for is unsettled, until an officer retries or resolves it;
    - Mark failed and Reset stale running take the row to FAILED keeping the
      code and the message naming the note (`writeStaleRunningXeroOperationReset`),
      and the operations panel explains it as a note made in Xero but not
      recorded: resolve by hand, never retry.

    Resolve by hand lifts it: its claim sets `manuallyResolvedAt` (and, with a
    number, the note and its link, under `lock(1)`, then the Payment row, in
    one commit). A PENDING copy of the same document (re-queued after Mark
    failed) does not refuse that resolve (`findQueuedLiveCopy`): the fence
    keeps it from minting, and the outbox closes it CANCELLED at its next claim
    (`findResolvedSiblingSince`) - or, when that check ran before the mark
    landed, the create does once the fence reads lifted
    (`passUnrecordedRefundNoteFence`); a copy RUNNING still refuses. So does
    the note being recorded through another row - the original a retry ran for,
    resolved with this note, or a retry that recorded it. The stamped row is
    then resolved with that same note's number: recorded on the row with no
    second link (`stampedUnrecordedNoteId`), so its resolved coverage counts
    nothing twice.
    The waiting notes then run, sized with the resolved note counted. A
    withdrawn resolve restores the fence. The alert and the audit row
    (`laterNotesHeld`) say whether the fence is up. Limits: before the stamp
    lands, the row holds others back only while its claim is live; a stamp that
    fails is logged and the alert then gives #4656's warning (later notes are
    sized without this one); a resolve with no number lifts the fence with the
    note still unrecorded, as for any plain resolve.
  - **The account-credit note's `MemberCredit` stamp, not confirmed: a
    stated limit.** `createUnappliedXeroCreditNote` stamps the note on the
    member's credit (`xero-account-credit-note-stamp.ts`) before its
    claim-guarded completion (#4372), and the stamp carries no claim. It
    cannot stamp a second note: it writes only the credit the row names, by
    id, else one by the old match, and only while it names none
    (`xeroCreditNoteId: null`, `INV-INT-036`, #4685). The inbound
    credit-note reconcile stamps through the same module, and only a note no
    lot or applied slice records yet, through a payment whose own outbox row
    raised it as an account-credit note (`isAccountCreditNotePayload`): the
    credit that row named, else the old match one credit at a time. A link
    alone - one #1925's local provenance wrote before #4712, or a note made by
    hand in Xero - stamps nothing (#4705). A manual resolve takes the note's
    number and stamps the credit with it (ALP-1198, `INV-INT-028`). After one
    made before the app asked for the number, the late note is the only one the
    app knows, and its completion
    lands on the resolved row too (`INV-INT-029`: a success lands on any row
    no claim holds) and raises #4374's alert, so the credit and the row name
    the same note. The stamp would outrun a refused completion only on a row
    another claim holds RUNNING, and no claim re-takes an account-credit
    create row: its retry runs inline on a row of its own, with the same Xero
    key, so Xero answers it with the same note. What stays: if Xero ever
    answered that retry with a different note (its key no longer honoured),
    the credit keeps whichever note stamped first while both rows record
    theirs - Xero then holds two notes, which the stamp neither causes nor
    could prevent.
- **The outbox.** After it claims a row and before any Xero call, the outbox
  asks `findResolvedSiblingSince`: was a sibling for the same document (same
  correlation key) resolved after this copy was queued? If so the copy is
  closed `CANCELLED`, because the hand-made document stands for it. An invoice
  or credit note Xero never answered for, once resolved, stands for a copy
  queued at any later time too (`findResolvedUnansweredCreate`, ALP-1198):
  its officer found the document there.
- **Resolve against a running retry.** The route refuses while the operation is
  RUNNING (a claiming retry), while a live copy of the same document is queued,
  or while a queued retry of it is RUNNING or started at or before the mark and
  completed at or after it (`findRetryOverlappingMark`,
  `xero-operation-resolve-guards.ts`). The queued-retry check runs after the
  mark is written, and a mark that finds one is withdrawn: a drain that read
  the row before the mark had already claimed its queued row, so the check sees
  it whether it is still running or has just finished, and a drain that reads
  after the mark refuses to run. A second officer is told "already resolved"
  only when the same check would keep the first mark. What remains: clock skew
  between the instance that wrote the mark and the one that stamped the retry,
  and a caller of `retryXeroSyncOperation` that bypassed the drain (none today).
  An extra invoice's mark instead looks before it commits, under the keys a
  retry claims its row under (`markResolvedInXero`, ALP-1179).
  A queued retry that stood down because it read a mark later withdrawn records
  that nothing ran and the operation may be unresolved. A stuck running retry
  points the officer at **Reset stale running operations**.
- **Applied-credit allocations and deallocations cannot be resolved.** Fixing
  Xero by hand does not converge the local credit-slice ledger, and an
  unconverged deallocation fences cancels, the hold-expiry cron and credit
  writes (`findAppliedCreditDeallocationFence`); a resolved one would hold them
  for good. They are retry-only: the route refuses them, and a mark on one
  written before this release is void on the retry path
  (`isResolvedInXeroForRetry`), so it can still be retried to convergence. The
  one failure a retry cannot fix, a credit note spent in Xero outside the app
  (#4218), converges itself for an applied-credit allocation (#4219, below, on its
  first attempt, or on a retry when it was recorded before that release); no
  officer mark is involved.
- **Repair tool.** `getBlockingOperation` returns a discriminated result:
  `retryable`, `blocked` (live, or refused by the retry helper) or `resolved`.
  A resolved row never outranks a newer live failure, and it is never dropped,
  because then every arm would read "nothing blocking" and queue a new document
  beside the one the officer made. `buildRetryAction` accepts only the
  `retryable` case. Resolved means "never re-run", not "never reported": where
  no document is recorded the arm reports `RESOLVED_IN_XERO_BY_OFFICER` at info
  level with no action, the booking page shows the same, and the reconciliation
  report data counts resolved rows (`resolvedInXeroOperations`) without calling
  them failures; the emailed digest does not show that count. The repeated-failure alert leaves them out too.

Scheduled hardening (cron tasks, all idempotent):

- `backfill` — `backfillHistoricalXeroObjectLinks`: creates canonical
  `XeroObjectLink` rows for pre-ledger history (runs `link-cleanup` too).
- `link-cleanup` — `cleanupStaleCanonicalXeroObjectLinks`: deactivates
  superseded canonical links. **Source-aware for payment refund notes
  (#2901):** a `source: STRIPE` payment refunded in steps legitimately holds
  one ACTIVE `REFUND_CREDIT_NOTE` link per refund delta (`INV-ADDPAY-020`),
  and its scalar `Payment.xeroRefundCreditNoteId` names only the latest of
  them — so cleanup never deactivates a LIVE active Stripe per-delta note link
  (resolved from the links' own payment ids, so a null scalar still shields
  them), while non-Stripe payment sources keep single-canonical enforcement
  and malformed (wrong `xeroObjectType`) or foreign (no such payment) links
  stay subject to cleanup. The exemption is status-aware: an active link whose
  recorded Xero status is VOIDED/DELETED is stale drift — a cancelled note is
  never coverage — and cleanup deactivates it (a local write, never a provider
  call), which re-arms the credit-reconciliation self-heal after an operator
  void. **Every such mirror, on any source (#4161),** and every inactive one
  that its own payment's `Payment.xeroRefundCreditNoteId` still names (#4192,
  left by the old cleanup's direct flip), is counted first
  (`cancelledRefundCreditNoteMirrors`, `pointedInactiveCancelledRefundNoteMirrors`
  in the run's summary). Each is then healed through `upsertXeroObjectLink`
  with its recorded status merged, never flipped directly: the link write
  deactivates it (`INV-ADDPAY-041`) and releases a pointer that names it
  (#4046). This catches a bank-transfer payment's canonical note voided before
  #4091, whose active mirror matched its pointer. Local rows only, no provider
  call, no money column. Each heal is its own transaction: it locks and
  re-reads the link and writes nothing if it changed, and it is deferred while
  another writer holds the payment row (taken `NOWAIT`) or the payment has a
  credit-note operation that could still mint
  ([CONCURRENCY_AND_LOCKING.md](../CONCURRENCY_AND_LOCKING.md#refund-note-link-heal-4161)).
  A healed link matches neither shape, so a second run changes nothing. A heal
  that fails is returned in `failedRefundNoteHealLinkIds`, after the rest are
  tried, and the cron records the task as failed; a deferred one is retried
  the next night. Before #2901's exemption, cleanup and that self-heal fed
  each other an unbounded duplicate-note loop: cleanup deactivated live
  coverage, reconciliation saw the shortfall and minted another provider note,
  the scalar moved, and the next cleanup deactivated the other side. The
  reconciliation report's stale/mismatched/duplicate drift classifications
  share the same status-aware exemption so the emailed digest cannot flag the
  multi-note contract as drift, and a new `overCoveredStripeRefundPayments`
  drift class flags a payment whose active, non-cancelled coverage exceeds its
  refunded total — the state that silently suppresses every later refund note
  and that nothing else detects.
- `report` — `sendXeroReconciliationReport`: emailed issue digest (repeated
  failures, unsupported partials, stale pending, persistently-failing inbound
  events, link problems).
- Repeated-failure alerting (`maybeNotifyXeroRepeatedFailure`) and the
  once-per-hour error alert (`notifyXeroSyncError`) keep failure noise bounded.
  The repeated-failure alert goes out once per correlation key per 24-hour
  window, held by an `AlertCooldown` claim on that key (#5407), so a subject
  the club saves for the alert cannot switch the limit off. The claim is kept
  once the alert is raised (sent, queued for retry, bounced or withheld on a
  copy), held for a day when nobody could receive it (the alert switched off
  or nobody opted in) or when it reached nobody and nothing will replay it (a
  copy failed before its mail log row existed, #5448). It is given back only
  when the send threw, or when the claim write itself threw (its stamp may
  have landed, so it is removed and the failure reported to the caller).
  The once-per-hour error alert uses the same sequence
  (`sendAdminAlertOncePerWindow` in `admin-alert-window.ts`) with one key for
  every error type, so the limit is still one alert an hour in all (#5407):
  two instances failing at once raise one alert, an alert queued for retry or
  withheld counts as raised, one nobody could receive (switched off, or nobody
  opted in) holds the key for a day, and one that reached nobody on a passing
  mail fault (every copy failed before its mail log row existed) holds it for
  the hour only. Senders that call `sendAdminXeroSyncErrorAlert` directly,
  rather than `notifyXeroSyncError`, neither hold nor are held by that hour;
  before #5407 the limit read any sync error row in the mail log, so a direct
  send held it too. Each direct sender reports one record an officer must act
  on, and most limit themselves with a claim of their own, once ever or per key.
- **One unanswered money document is told at once** (ALP-1198, `INV-INT-058`).
  The repeated-failure alert needs three failures in a day, so
  `alertUnansweredXeroWrite` sends the same email the first time an invoice,
  credit note, payment, allocation or bank transaction ends FAILED or PARTIAL
  under `XERO_WRITE_UNANSWERED` (a time-out, a dropped connection or a 5xx; a
  dead worker's is not told, because an officer has just reset it): once ever for each document, by the key it was
  first sent under, so a Retry on a row of its own tells nobody again, and stored
  as owed so a stop before the send does not lose it. A contact is not told of, nor
  a payment or allocation row that is one part of a larger job, whose own row is.

### Repairing Stripe refund-note links (#2901)

Operator runbook for an instance damaged by the pre-#2901 cleanup loop: some
per-delta `REFUND_CREDIT_NOTE` links are wrongly inactive locally, and Xero
holds surplus duplicate credit notes (each usually with a refund payment
recorded against the Stripe bank account) that no money movement backs.

The repair is dry-run-first and split between Xero (manual, operator-only) and
the local ledger (scripted). **No code path ever voids or deletes a Xero
document automatically** — that judgement stays with the operator.

1. **Record live note statuses, then review the dry run** (keep the output
   with the change record):

   ```bash
   pnpm run xero:refund-note-link-repair --record-statuses   # all refunded Stripe payments
   pnpm run xero:refund-note-link-repair --record-statuses --payment <id>
   ```

   `--record-statuses` fetches each linked credit note from Xero (read-only
   GETs — nothing is created, voided or deleted) and merges its live
   `status` onto ALL of that note's local links, **including inactive
   ones**, then prints the dry-run report. This step is what makes the
   report trustworthy: inbound reconciliation structurally cannot stamp a
   status onto an inactive link (it reaches links only while they are active,
   or through the scalar pointer), and **a link whose live status was never
   recorded is never reactivated** — the report renders it as
   `status unknown`. For each payment whose active coverage diverges from the
   **cash refund-note target** — the provider-backed cash evidence of
   INV-PAY-050 (#2902) less refunds of late captures Xero never received
   and (#4322) of any other capture the booking's invoice never received
   (`findCapturesXeroNeverReceived`; a duplicate refunded before the invoice's
   build is one, by the link's `paymentIntentIdsRefundedAtBuild`, written on
   every new link, empty too, or for an older link without it by every refund
   predating the create's queueing)
   (`resolveRefundNoteEligibleCash`,
   `INV-PAY-110`, #3635), shown beside the
   raw refunded mirror with the rule that produced it (`provider-ledger` /
   `legacy-mirror`) — the report lists
   every refund-note link (active/inactive, recorded or payload-recovered
   amount, recorded Xero status) and the plan. Active coverage counts notes
   an officer resolved in Xero, as the enqueue does (`INV-INT-025`), and a
   resolved note whose amount cannot be read blocks the payment, unless its
   note is voided or deleted (#4250). The plan: reactivations (oldest first,
   never past the cash target), active links mirroring notes already
   VOIDED/DELETED in Xero (always deactivated — a cancelled note is never
   coverage), and what still needs manual review. A payment whose cash
   target is ZERO while refund notes are active is the #2902 fictitious
   shape: an account-credit-only cancellation carrying a cash refund note
   (and usually a Stripe-bank refund payment) no Stripe transaction backs.
2. **Fix the Xero side manually.** In Xero, void the surplus duplicate credit
   notes (and remove their refund payments) so exactly the notes matching the
   real refund deltas survive. **No code path ever does this for you.** Void
   none on a payment while a failed card refund's job there still offers **Record
   its replacement** and that refund's own note is live (ALP-1160): until that
   is done the coverage reads too high.
3. **Re-run `--record-statuses` and review again**: the voided notes are now
   recorded VOIDED (their still-active mirrors land inactive on recording,
   exactly as the inbound webhook would record them) and the previously
   ambiguous payments should read `REPAIRABLE`. Note the payment ids you are
   approving.
4. **Hold the Xero outbox during the apply window** — do not trigger
   `POST /api/cron/xero` or the admin outbox drain while step 5 runs. The
   outbox executor prices a credit note from a lock-free coverage read taken
   seconds before its provider call, so changing coverage mid-flight could
   mint a duplicate note — and so could the background retry drain and the
   admin panel's manual retry, which execute the same mint. The script
   refuses any payment with a credit-note operation that could still
   execute — a CREATE that is queued, running, awaiting payment
   confirmation, **or FAILED/PARTIAL while still marked replayable and not
   resolved in Xero** (that combination is exactly what manual retry and
   requeue accept, and the credit-note retry runs while its row still reads
   FAILED), or a queued/running REQUEUE of one — re-checked inside each
   transaction. To clear a failed credit-note operation's block, retry it to
   completion, **mark it non-replayable**, or **mark it resolved in Xero** in
   the admin Xero panel. Either mark makes it terminally dead: since #3635
   (`INV-INT-025`) no retry path re-runs a resolved operation, so it no longer
   blocks. The apply transactions also re-sum
   coverage after their claims and roll back on any divergence — but not
   racing the executor at all is the cheap, certain option.
5. **Apply, bound to the payments you reviewed** (local ledger writes only,
   each payment in its own transaction, re-planned from an in-transaction
   snapshot and applied through status-guarded claims whose matched counts
   must equal the plan; safe to re-run — a second pass finds nothing). Each
   transaction takes the payment's row first, so a Xero void that arrives by
   webhook during the apply never leaves the payment's refund-note pointer on
   the voided note; when the repair retires the note the pointer names, it
   moves the pointer to the newest live note that may hold it, or clears it
   (ALP-923):

   ```bash
   pnpm run xero:refund-note-link-repair --apply --payment <id> [--payment <id>...]
   ```

   `--apply` refuses to run unscoped: it takes the reviewed payment ids so it
   can never write a plan no human saw. It re-records live statuses first
   (`--skip-status-check` opts out when Xero is unreachable; unknown-status
   links are never reactivated either way). A failed payment rolls back and
   is reported without aborting the rest of the run.

The script never reactivates unrelated links (other roles/object types), links
on non-Stripe, never-invoiced or nonexistent payments, links whose note is
VOIDED/DELETED **or whose live status was never recorded**, or any set that
would push coverage past the cash refund-note target. A plan that lands SHORT
of the target still applies its honest writes — once the phantom coverage is
gone, the daily credit-reconciliation self-heal issues one note for exactly
the uncovered remainder (never void anything just to force an exact landing).
A payment whose active, non-cancelled coverage EXCEEDS the target is reported
for manual review in Xero and left untouched — including the #2902
account-credit shape above, where the operator voids the fictitious notes and
their Stripe-bank refund payments in Xero, records statuses, and the next
apply run deactivates the local mirrors. Modules:
`src/lib/xero-refund-note-link-repair.ts` (planner/applier, no provider calls)
and `src/lib/xero-refund-note-status-recorder.ts` (read-only status GETs).

### Voided bank-transfer refund notes (#4162)

Owner decision 17 Oct 2026 ("undo, then ask once", `INV-ADDPAY-042`). The
treasurer's hand-back is the record that a bank refund was paid; its refund
credit note mirrors it. A void in Xero means "this refund is no longer
recorded", and only the treasurer knows whether the transfer went or bounced.

**The nightly follow-up** (`src/lib/bank-refund-void-follow-up.ts`) runs in the
02:25 slot right after `link-cleanup`, whose #4161 heal turns voided mirrors
off (job `xero-bank-refund-void-follow-up`, local rows only, so it runs with
Xero disconnected too). For each refund-note link on an
`INTERNET_BANKING` payment whose recorded status is VOIDED or DELETED, in either
role (`REFUND_CREDIT_NOTE`, or a refund request's own `REFUND_REQUEST_CREDIT_NOTE`, #4391), the
classifier (`src/lib/bank-refund-void-scan.ts`) answers one of:

| Answer | What happens |
| --- | --- |
| awaiting heal | The mirror is still active: the next night, after the heal. |
| handled | Its nightly follow-up exists (the key is the claim); a link marker records a spare, a person's answer, or picks in full; or a person's picks add up to its amount (one pick when its amount cannot be read). Nothing more. |
| deferred | A refund-note create on the payment could still mint (a row whose note Xero voided never counts). Tried again next night; listed on Stuck States after 7 days and counted in the run's summary (`deferredOverdue`). |
| asked | A refund request's note only (#4391): another voided note of the same request already put its refund on Money to settle, and that question is open. Nothing moves, and it is not listed, unless it is a retired note (for its Undo). |
| spare | Live notes plus notes resolved by hand (`INV-INT-025`, never a resolved row whose own note Xero voided, #4250's shared rule, nor a refund request's note, #4265) still cover every bank hand-back and the eligible card refund cash (`resolveRefundNoteEligibleCash` less paid-another-way cash): nothing moves; a `bankRefundVoid` marker on the link records it. |
| undo | In one transaction under `lock(1)` then the Payment row: insert the follow-up (`CANCELLED_BOOKING_HAND_BACK`, key `bank-refund-void:<paymentId>:<creditNoteId>`), unwind the amount from the allocation (`unwindLocalRefundAllocation`, oldest first, never below card refunds), reverse the hand-back's `BANK_REFUND` line (`settlementLineReversal`) and recompute the total (`reconcilePaymentAggregates`). No email, booking event or provider call. |
| unmatched | The amount cannot be read, no single live hand-back line has it, the detail no longer holds it, it recorded a card refund's record (a "Paid another way" close or shortfall), it recorded a card refund itself (#4312, `card-refund`: a note keyed on its `PaymentRefund`, by its payload or its key), or a person has picked part of it: listed on Stuck States. A person picks the live bank refunds it recorded, one at a time, and the same undo runs for each (`pickRefundForUnmatchedVoid`, owner 18 Oct 2026), claimed under `bank-refund-void:<paymentId>:<creditNoteId>:<lineId>`; never a line its own task's live notes still record even in part (shown with its live share, left to a recorded answer), nor one larger than what is left of the note's amount. The pick that leaves nothing to pick writes a `picked` marker. A card refund's record has nothing to pick - its note is re-raised from the repair tool and the answer recorded; nor does a card refund's own note (`isCardMoneyVoidReason`), which takes a recorded answer once Xero is checked: nothing re-raises it, so a person raises it by hand where Xero should still show it. A late capture's refund is no exception: its voided note keeps its credit note's id, so the capture's sizing (`noteLateCaptureRefunds`, `classifyLateCaptureCardNote`) still counts it and a later refund of the capture asks only for itself; any other row with nothing to pick says why and takes a recorded answer. |

A note is matched to the hand-back it recorded by the task it names - a
cancellation's note carries `handBackTaskId` in its payload since #4162 (never
in its key), a review's `reviewTaskId`, a follow-up's fresh note
`paidAnotherWayTaskId`, a hand-made note's link `handBackTaskId` - and that
task's live line for exactly the note's amount. An older note naming no task
takes the one live hand-back line of its amount, only when no other live
`BANK_REFUND` line on the booking has that amount. A line whose own task's live
notes (create rows naming the task, or a hand-made link) still record any of it
is never matched: an undo takes back the whole line.

**A refund request's own note** (#4391, owner decision) takes the same answers
with its own reading of them, because it stands for that request's refund and
nothing else:

- There is no heal to wait for, so a voided one is handled the same night.
- It is deferred only by that request's own note create still to run, or by a
  fresh note a person asked for that failed and may still be retried.
- It is spare only when the request has another live note of its own. The
  payment's notes never cover it, and it never covers them (#4265).
- It is undone only when the request's own hand-back is live for exactly the
  note's amount. Where another voided note of the same request already put the refund
  on Money to settle and that question is open, it is `asked`: it has no refund left
  and is not listed, so one refund is asked about in one place (a retired one is, for
  its **Undo retirement** alone). Once the question is answered it is classified
  afresh, and never matched to the refund that answer recorded, which was made after
  it. It is unmatched, with a reason, where one note is linked in both
  roles (`linked-twice`) or an officer resolved the request's note by hand and no
  number was recorded (`resolved-by-hand`). Both may still be picked, and the
  panel says what to check in Xero first. An answer on one row of a note
  linked twice would settle both, so it is refused while the other row has a
  refund to pick.
- Its follow-up carries its context under its own key,
  `refundRequestVoidFollowUp`, with the request's id.

**The switch, for the payment's own notes only.** Until
`XERO_ENABLE_BANK_REFUND_VOID_WRITES=true` the job classifies and logs them, and
writes nothing for them; a person's pick or ordinary answer on one is refused
(409). A refund request's notes have no switch, no report-only stage and no cap
(owner decision): they are undone from the first night. One predicate decides,
`mayWriteBankRefundVoid(role)`, and the run's result says both
(`modes.paymentNotes`, `modes.refundRequestNotes`). Explicit **Undo retirement**
remains available: it restores the original note rather than answering a void with
a replacement. Each night a note is classified unlocked first; only a spare or an
undo takes the locks, and handled notes are left out of the scan in SQL.

**The answers** (refund list, `resolveManualRefundTask`): a fresh note is queued
in the completion's transaction, keyed and sized on the follow-up (the
`paidAnotherWayTaskId` path a card refund shortfall uses: Xero key
`payment:<id>:refund-credit-note:paid-another-way:<task>:<own cover>:v3`), dated
today. "Already in Xero" reads the hand-made note by number before the
transaction (`getCreditNotes`, and the payment's invoice for its contact,
`bank-refund-void-answer.ts`, checked by `xero-refund-note-check.ts`; one retry, 5s wait, "Xero is busy" on a rate
limit, "try again tomorrow" on the daily limit), checks it is an `ACCRECCREDIT` that is AUTHORISED or PAID, for the
amount, in the refund's currency (ALP-1123, above), for the invoice's contact (else the owner's), allocated to no other
invoice, tracked by nothing else here (this payment's own inactive,
non-voided link is reactivated) and named by no credit-note create, on any
payment, that is resolved by hand or not yet SUCCEEDED (#4321: with no live
link, a resolved row counts the note as its own refund's, and the resolve route
can still flip an unfinished one). Since #4421 a FAILED row an officer resolves
after making its note by hand records that note, on the row and as a link, so
it is refused too; a row resolved before then names none. The completion links
it, through the writer the resolve shares (`writeHandMadeRefundNoteLink`), as a per-refund
`REFUND_CREDIT_NOTE` naming the follow-up. A void, or a newer reading, that
commits before that link write is kept under the link's row lock and the answer
is refused (#4288). After
the commit the note is reconciled once more (`reconcileXeroCreditNote`), so a
later void is caught. A fresh note is refused on a payment with no Xero invoice, and when
nothing could be queued.

For a refund request's follow-up (#4391) the fresh note is the request's own, not
the payment's: key
`payment:<id>:refund-request-credit-note:<request>:v1:after-void:<voided note ids>`,
(stored cut to a hash, so its row also lists those ids as `afterVoidCreditNoteIds`),
role `REFUND_REQUEST_CREDIT_NOTE`. It and its refund payment carry the **voided
note's own date**, never today's. The date is read from Xero, because it may have
been changed there; what the app sent is used only where Xero holds no such note
or gives no date, and the answer is refused where neither says. Where Xero refuses
the date as locked, the row fails with `REFUND_NOTE_DATE_LOCKED` and says to raise
the note by hand and mark the job resolved. A hand-made note is checked the same way and linked in the
request's role.

**Count before switching on.** `pnpm run xero:bank-refund-void-count` (read-only:
no transaction, no lock, no write, no provider call; `--list` adds ids,
`--json` is machine-readable) sorts every voided note with the job's own
classifier into: awaiting heal; handled (follow-up, spare, answered, picked);
deferred; asked; spare; undo with the payment's total already below its detail or
still equal to it; unmatched by reason (amount unknown, no line, ambiguous,
detail short, paid another way, coverage unknown, linked twice, resolved by hand, partly picked - counted at
what is left to pick). It also counts bank-transfer payments whose
total is below their detail with no void, which the job never touches, and
says how many payments hold several voids (each note is counted against today's
records, so those can overstate). Refund requests' notes are counted on a line of
their own, as the switch does not govern them; and #4391 asks for no count first.

### Voided card refund notes (#6010)

Owner decision 24 Dec 2026 (`INV-ADDPAY-069`): the app asks an officer and never
makes another card refund note by itself. It replaces the 21 Oct 2026 decision on
#4250. Stripe proves the money left, so nothing is unwound: the refund stays in
the payment's detail and its gap stays open, held.

**One reading** (`readCardRefundVoidHold`, `src/lib/card-refund-void-hold.ts`).
A card payment's gap is payment-wide, so it is shared among the payment's voided
notes, each up to its own amount: unanswered ones first, newest void first, then
those answered "none needed". What is left was never raised, or its note failed,
and is raised as before. An unanswered note whose "none needed" was taken back
(below) goes before a newer void, so the officer is asked about the answer they
gave. A note whose amount cannot be read is shared last and takes all that is left.
A link counts by its recorded status, active or not, so nothing waits for #4161's
heal. Coverage is read before the hold: a void landing between the two raises too
little, which the next nightly check makes good, and never the voided note again.
A note's own run reads the cover once more after the hold
(`src/lib/card-refund-note-size.ts`). If it moved, the run raises nothing and its
row goes back to `PENDING` for the next run, with no failure recorded: "I've
already made one" adds cover and lets the refund go in one commit, so a run that
read either side of it would raise a second note.

| Situation on one card payment | Held | Raised |
| --- | --- | --- |
| $50 note voided; another $30 refund never had one | $50 | $30 |
| One $80 note covering two refunds, voided | $80 | nothing |
| Voided note already replaced (a **spare**) | nothing | nothing |
| $50 note voided and answered "none needed"; then a new $20 refund | $50 | $20 |
| A "Paid another way" close's own note voided | that close's own share | that close's note never again; the card ask is unchanged |

**Every door reads it**: the enqueue (`enqueueXeroRefundCreditNoteOperation`),
the note's own run (`createXeroCreditNote`), the nightly check and its
missing-note list (`readRefundCreditNoteGap`,
`src/lib/xero-refund-credit-note-gap.ts`; held payments leave the list before its
limit), the booking repair tool, and an officer's retry
(`src/lib/card-refund-void-retry.ts`, refused with a 409 when nothing is left to
raise). A close's voided note holds back that close alone (`readCloseVoidShares`),
at the enqueue, the run and the retry. A row from before per-refund notes, which
records no watermark, is sized as a further refund's note on a payment with any
voided note, marked spare or not, so its run raises only what is uncovered and
not held; if its note is voided while it runs, the run fails and is retried. A
run held in full closes its row `CANCELLED` with `skippedAwaitingOfficer`, and
the operations list labels a row **Waiting for an officer** for as long as its
payment is held.

**Spares** (`src/lib/card-refund-void-scan.ts`, measured in
`src/lib/card-refund-void-cover.ts`). Each night, before the
missing-note list is read, a voided note other notes have replaced is marked
`bankRefundVoid: { outcome: "spare" }` on its link, so it cannot hold a later
refund. Until that run a new refund on such a payment may be asked about rather
than raised. Nothing takes the nightly mark off again, and holding nothing is not
being covered:
another voided note may have taken the gap, or a refund may have failed. So a
card note is a spare only when the card gap is zero and live notes add up to
every refund the payment made, including those that failed, those of a capture
Xero has no receipt for, and money on the refunded total with no refund row; a
close's note, only when the close's own live notes answer it. A note left
unmarked may be asked about later, which is the safer error. That can go on for
good on a payment with a failed refund (even one retried and noted), a refund of
a capture Xero never received, account credit, or money handed back for an edit:
no live note answers those, and none is taken off, because nothing would put
right a mark made on a wrong figure. Nothing is marked while a card refund's reversal
is on its way to Xero (`INV-PAY-151`), which takes cover away when it lands, or
within an hour of an officer's resolve on the payment, which can still be
withdrawn. Locks:
[Marking a voided card refund note spare](../CONCURRENCY_AND_LOCKING.md#marking-a-voided-card-refund-note-spare-6010).

**Who is told.** Stuck States lists every held note, whether or not the booking
has a Xero invoice, and the nightly credit check alerts
(`CARD_REFUND_VOIDS_TO_ANSWER`: a count and payment ids, no name or note text; a
payment that could not be checked is named too, and hides no other).
There is no email of its own.

**An officer's answer** (`answerVoidedCardRefundNote`,
`src/lib/card-refund-void-answer.ts`), once per note, from Stuck States. No
answer changes a refund row, the refunded total or the money ledger: Stripe
proves the money left. There is no environment gate:
`XERO_ENABLE_BANK_REFUND_VOID_WRITES` is the bank follow-up's only.

| Answer | What is recorded | What the note holds afterwards |
| --- | --- | --- |
| **Make a new credit note** | the marker, and one outbox row for exactly the held amount, naming what the voided note answered (its payment intent, or its "Paid another way" close) and crediting the same invoice | nothing |
| **I've already made one** | the marker, and a refund-note link to the officer's note, naming the voided link (`voidedLinkId`), its payment intent or close (`paymentIntentId`, `paidAnotherWayTaskId`) and the invoice it credits (`creditsInvoiceId`) | nothing: the new link covers it |
| **None is needed** | the marker, with the officer's reason | the amount answered, unless a card refund on the payment fails later (below) |

The marker is `bankRefundVoid` on the voided link, with that answer as its
outcome (`fresh-note`, `recorded-in-xero`, `none-needed`), and is the claim: a
second press, or a second officer, gets a 409 and queues nothing. The answer is
also refused unless the note still holds the amount the officer was shown.
**Make a new credit note** is refused for a note retired because Xero does not
hold it (use **Undo retirement** if the connected organisation now holds the
original), for a refund with no Xero invoice or receipt to credit, and while
another note for the payment is on its way in its place. **I've already made
one** reads the officer's note from Xero first (`verifyHandMadeRefundNote`):
authorised or paid, for the invoice's contact, in its currency, for exactly the held amount and
allocated to no other invoice, not one the app already holds. It is read again after the commit,
so a later void is caught. A new note that fails is raised as any failed note
is; one that is itself voided is asked about again. Every refusal records
nothing.

**One answer never decides another refund's money**
(`src/lib/card-refund-void-settle.ts`). The gap is shared afresh each time it is
read, so:

- a new note, or one already made, first caps every other unanswered note in the
  same pool at what it holds then (`cardRefundVoidShareCents` on its link), or it
  would take the money the new note is for. An answer of none needed caps no other: being
  asked twice is the safer error. Stated limit: the cap goes by the refunded
  total as it stands. With two $50 refunds, both notes voided, and the total $50
  short (#3640), a new note for one caps the other at $0, and once the total is
  put right the app raises that $50 without asking;
- a note answered "none needed" is trimmed to what it still holds, and becomes a
  spare at nothing, before and after every answer about the same money: the
  payment's card refunds, or one close. Left whole, it would swallow the next
  refund and nobody would be asked;
- when a card refund on the payment fails, an organiser-paid joiner's included,
  each "none needed" about a card refund is settled
  (`settleNoneNeededAfterFailure`). The gap is one figure for the whole payment,
  so the app knows the answer was about the failed refund only when the answers
  account for every card refund there. Then they are trimmed to what is still
  refunded. Otherwise the answer is taken back and the officer asked again, with
  the reason given before (`cardRefundVoidAskedAgain` on the link): kept, it
  could hold back the refund sent again, and trimmed, it could have a note made
  for money the officer said needs none;
- when an officer gives the number of a failed refund's reversal invoice, that
  refund's note covers nothing more, and what it covered of a voided note's
  refund is asked about (`askAgainForReturnedMoney`): "none needed" is taken back
  and asked whole, even one an answer trimmed to a spare (never one the nightly run
  marked: live notes covered every refund then, so the money is a later refund's),
  a new or recorded note for the rest alone, and a capped note
  may hold that much more. Each note takes no more than its own amount less what
  earlier answers noted: each "a new note" or "already made" taken back adds its
  cents to `cardRefundVoidSettledCents` on the link, which never comes down and
  comes off every later share. So a $50 note answered at $20 and then at $30 has no
  room for a third return. Money under no voided note is raised as any missing
  note is;
- an older release, during a deploy or after a rollback, does neither: it raises
  a note for money answered "none needed", or records a failure, and leaves the
  answer at its old amount. The nightly run settles that
  (`readOutlivedNoneNeeded`, `settleOutlivedNoneNeeded`), on the payments whose
  voids are never marked spare too. An answer whose note holds nothing becomes a
  spare. One that still holds something is taken back and the officer asked
  again, about no more than that: it may be a refund made since the older
  release's note, which nobody was asked about. So is one to which money can come
  back, because a card refund on the payment ever failed, one is left out for
  want of a receipt in Xero, or the refunded total falls short of its refund
  rows. That one may hold up to what the answer was about. The run goes by what
  the note holds, so a refund made before it, and at least as large as the
  answer, looks like the refund the answer was about: nothing is settled, and
  nobody is asked (step 8 of "Rolling back" says what to do). That can follow a
  rollback, a deploy or a note resolved by hand: on this release alone, a $40
  refund is answered none needed, the same day a failed row naming a $40 note is
  resolved by hand, and another $40 is refunded before the run.

**None is needed** is refused while a failed card refund on the payment is still
to be sent again or closed, or its close's reversal invoice is still to reach
Xero, and another note covers part of what is refunded: the amount shown would
grow, and the rest would be raised with nobody asked. One resolved by hand
without saying whether it was made refuses all three answers until an officer
says so on the Xero operations list (`INV-INT-054`); one said not to have been
made is waited on no longer. A "Paid
another way" close's own note is never refused this way: no card refund changes
what the bank paid. The other two answers are taken as usual, unless another unanswered
voided note of the payment's card refunds holds less than it could: they would
cap it there, and the rest would be raised the same way. With two voided notes
over one
refund, "none needed" on the first moves the question to the second.

All three answers about a card refund are refused while an earlier "none needed"
on the payment waits for the nightly run to take it back (above). Answering would
trim it first, and could leave it holding a refund nobody was asked about. That
is usually an older release's doing, but a refunded total that falls short, or a
capture's receipt retired in Xero, does it too. An answer about a close touches
no card refund's note, so it is taken.

Within an hour of an officer's resolve on the payment, which can still be
withdrawn, an answer that may rest on it is refused: any answer, about a close
too, that would trim a "none needed", the one being given included; and, where
another note covers part of what is refunded, a "none needed" about less than
the note could hold, or another answer that would cap another note below what
that one could. An answer that leaves nothing out is taken.

Locks:
[An officer's answer about a voided card refund note](../CONCURRENCY_AND_LOCKING.md#an-officers-answer-about-a-voided-card-refund-note-6010).

**Deploying.** No migration and no backfill: notes voided earlier are read by the
same rule. A replacement already queued is stopped by the note's own run, once
the new release runs it. While old copies still run, they can each raise a last
replacement for a refund whose note was voided: the old 5:00 am credit check, on
up to 50 payments; an old worker, for a row already queued; and an officer's
Retry on an old page. A later nightly run then marks those voids spare, or, on a
payment whose voids are never marked, settles a "none needed" answer (above).
Until that run, such an answer can hold back a new refund with nobody asked. The
run then asks an officer about it, unless the refund is as large as the answer:
see step 8 below, and check such a payment by hand.

**Rolling back.** A release from before the officer is asked raises a new note
for a voided card note again. It cannot read an answer, only the notes recorded
on the payment, so what it does depends on the answer:

| On the payment | What that older release does |
| --- | --- |
| Not answered | Raises a new note |
| **Make a new credit note** | Nothing more: the new note is recorded |
| **I've already made one** | Nothing more: the officer's note is recorded, so keep it |
| **None is needed** | Raises a new note, because it cannot read that none is needed |
| A note made by hand that nobody recorded | Raises a new note, so Xero holds two for one refund |

It raises none at all for a booking with no Xero invoice, nor again for the note
of a "Paid another way" close. So a note made by hand is voided only after the
rollback, once the old release's own note is there:

1. Before rolling back, ask the officers to answer everything on Stuck States
   under **Voided or retired card refund notes to answer**, and to choose
   **I've already made one** for each note they made by hand. That is the one
   answer that stops the older release making a second note.
2. Write down the booking, note number and amount of any hand-made note the app
   would not record, and the booking and amount of each refund answered **None
   is needed**: the audit log lists them under
   `booking-payment.card-refund.void-answered`. The older release has no such
   panel.
3. Roll back in the ordinary way
   ([Rollback](../../DEPLOYMENT.md#rollback)). Scheduled jobs stay on.
4. The old 5:00 am credit check then raises one note for all of a payment's
   refund money that has none, on up to 50 payments a night. It leaves a payment
   alone until 24 hours after its last change. Until step 5 is done, Xero holds
   both notes.
5. Each morning, look in Xero for the older release's note on each booking you
   wrote down for a hand-made note. When it is there, void the note made by
   hand. If its amount is not what you expect, check the payment's refunds
   first. Never void one recorded with **I've already made one**: the older
   release would replace it.
6. Keep the note made by hand where the older release raises none: a booking
   with no Xero invoice, or the note of a "Paid another way" close. Voiding it
   there would leave that refund with no credit note.
7. Leave the older release's note for a refund answered **None is
   needed** until you upgrade again: voided before then, it is made again the
   next night. Wait for the first nightly credit check that follows the upgrade,
   and until no credit note for the payment is waiting or failed on the Xero
   operations list. Then do step 8.
8. Check by hand each payment you wrote down for **None is needed**. A card
   refund made before that first check may have been held back by the old answer,
   and one as large as the answer is on no list. A refund that failed and was
   sent again counts as one of these: it is a new refund.
   - If Stuck States lists a refund made since the answer, choose **Make a new
     credit note** for it first, unless it needs none.
   - Add up the payment's card refunds that need a credit note: those that still
     stand, without the ones answered **None is needed**. Compare that with the
     payment's live credit notes in Xero.
   - **The notes come to more, by the older release's note:** void that note.
     The app then lists it: answer **None is needed**.
   - **They are the same:** leave them. The older release's note now stands for
     the later refund. If someone has voided it, choose **Make a new credit
     note** when the app lists it.
   - **The notes come to less, and nothing is listed for the payment:** make a
     note in Xero for the difference.
   - **Anything else:** check the payment's refunds one by one before you void
     or make a note.

A hand-made note recorded for a "Paid another way" close is not read as that
close's by an older release, so it can lower what that release raises for the
payment's other card refunds. Check such a payment's notes against its refunds.

A release that asks the officer but has no answer buttons reads all three
answers and raises nothing by itself, so nothing above applies to it. It ignores
the cap on the other notes and never settles a "none needed", so it can ask about
more than it should, and a later refund on a payment whose refund failed after
"none needed" can go without a note. The first nightly check after you upgrade
again settles those answers. Check a refund made before that check by hand, as in
step 8. An answer already taken back is simply asked about again, without
the reason given before.

### A later refund folded into the first note (#4230)

A bank-transfer payment issues its refund notes through the single-note branch
of `enqueueXeroRefundCreditNoteOperation`: once the payment has its one
canonical refund note, a later enqueue that is not keyed per refund
(`reviewTaskId`, `paidAnotherWayTaskId`) is taken as a replay and raises
nothing ("already linked"). That is right for a replay, and wrong for a
second, distinct refund - for example a cancellation hand-back completed after
another refund made the canonical note, or a refund request's card part
approved after the cancellation's note (`refund-requests/[id]` queues it with
no keyed options). #4287 lists every writer that reaches the branch, the
webhook card-refund delta, the nightly self-heal's re-ask and the late-capture
note among them. The refund is paid and recorded on the charge rows, but no
note in Xero carries it. The inbound recount then reads Xero as accounting for
less than the rows, and the floor (`INV-ADDPAY-021`) keeps the rows and alerts.

**Since #4287 a cancellation hand-back no longer folds.** Completed after the
payment has its canonical note, it gets a note of its own, keyed and sized on
its task
([A later bank-transfer hand-back gets its own note](#a-later-bank-transfer-hand-back-gets-its-own-note-4287)).
**Since #4312 three card writers no longer fold either.** A refund request's card
part, a refund made in the Stripe dashboard and a late capture's refund each get
a note of their own, keyed and sized on the card refund
([A card refund on a bank transfer gets its own note](#a-card-refund-on-a-bank-transfer-gets-its-own-note-4312)).
No other writer card-refunds money Xero holds on a bank-transfer payment: a
cancellation gives a member account credit and pays an organisation back by
hand (ALP-1161), never a card refund (`cancelRefundDisposition`); an edit's reduction goes back by hand, because
its card refund needs a payment taken through Stripe (`hasSucceededPayment` in
`applyPaymentAdjustments`, `editRefundGoesBackByHand`); and a group cancel
refunds to a card only the children paid by card. Two other card refunds can
land on one, and neither is owed a note: a duplicate capture's (#4211, a bank
receipt counts as the booking's settler) and a superseded intent's that
captured anyway. Neither capture was ever receipted in Xero - a bank-transfer
invoice records no Stripe payment - so a note would credit money Xero never
received. Each records its refund row the moment Stripe answers, so
`charge.refunded` usually finds nothing new; if the webhook records one first,
its refund goes in the delta to the single-note branch, as before #4312.
Refunds folded before either release stay folded: nothing raises their notes,
and the deploy note below is how they are found.

**The alert is true, so the recount does not add the cash (owner decision 22
Oct 2026).** Adding the folded refund to the recount, as #4215 does for a
refund request's paid-back cash (whose own note exists under another role),
would silence the only signal: for a card part the refund-note gap reader
(`readRefundCreditNoteGap`) shows nothing uncovered, because the bank note's
coverage hides the card cash. So the alert names the payment, its booking and
the note whose change raised it, and its advice
(`BANK_TRANSFER_REFUND_SHORTFALL_ADVICE`, quoted by the Xero guide's
troubleshooting row) asks for a note by hand only for a refund whose note was
never raised. A void reaches the alert only where a person can act on it or has
answered it: while the nightly follow-up will settle a voided note by itself, or a
payment's own unsettled one takes no answer because its switch is off, the floor logs at info and raises
nothing (`hasVoidAwaitingFollowUp`, the job's own classifier), and once the follow-up has undone it the
rows no longer hold its cash. What is left is a void listed on Stuck States, or one answered with the cash
still recorded (a `bankRefundVoid` marker on its link), whose replacement comes
from that answer on the refund list or Stuck States, never by hand. #4287
gives a later cancellation hand-back its own note (`INV-ADDPAY-043`), and #4312
a card refund (`INV-ADDPAY-047`). Pinned on real PostgreSQL by
`xero-bt-recount-handbacks`, which also pins two cases that are safe: a group
organiser's hand-back (#4042) moves no payment's total, since each joiner's
refund sits on the joiner's payment under its own note; and the recount writes
`Payment.refundedAmountCents` and never the charge rows, which the paid cancel
folds later (#1491) and the floor reads as its detail.

**Deploy note (#4230).** No schema changes. A payment already holding a folded
refund alerts on each reconcile of its notes. List the bank-transfer payments
whose paid-back refunds add up to more than their live refund notes
(read-only), so an officer can raise the missing notes by hand:

```sql
SELECT p.id, p."bookingId", p."refundedAmountCents",
  (SELECT COALESCE(SUM(t."refundedAmountCents"), 0) FROM "PaymentTransaction" t WHERE t."paymentId" = p.id) AS "rowsRefundedCents",
  h."handBacksCents", u."undoneCents", r."cardRefundsCents", n."refundNotesCents"
FROM "Payment" p
CROSS JOIN LATERAL (
  SELECT COALESCE(SUM(m."amountCents"), 0) AS "handBacksCents"
  FROM "ManualRefundTask" m
  WHERE m."paymentId" = p.id AND m.status = 'COMPLETED'
    AND (
      (m.kind = 'CANCELLED_BOOKING_HAND_BACK'
        AND NOT starts_with(coalesce(m."occurrenceKey", ''), 'edit-refund-hand-back:')
        AND NOT starts_with(coalesce(m."occurrenceKey", ''), 'refund-request-hand-back:')
        AND NOT starts_with(coalesce(m."occurrenceKey", ''), 'bank-refund-void:'))
      OR (m.kind = 'EDIT_FINANCIAL_REVIEW' AND m."settlementDirection" = 'REFUND_TO_MEMBER'
        AND EXISTS (SELECT 1 FROM "Booking" b WHERE b.id = p."bookingId" AND b.status = 'CANCELLED'))
    )
) h
CROSS JOIN LATERAL (
  SELECT COALESCE(SUM(v."amountCents"), 0) AS "undoneCents"
  FROM "ManualRefundTask" v
  WHERE v."paymentId" = p.id AND v.kind = 'CANCELLED_BOOKING_HAND_BACK'
    AND starts_with(v."occurrenceKey", 'bank-refund-void:') AND v.status <> 'COMPLETED'
) u
CROSS JOIN LATERAL (
  SELECT COALESCE(SUM(f."amountCents"), 0) AS "cardRefundsCents"
  FROM "PaymentRefund" f
  WHERE f."paymentId" = p.id AND f.status NOT IN ('failed', 'canceled')
) r
CROSS JOIN LATERAL (
  SELECT COALESCE(SUM(CASE WHEN jsonb_typeof(l.metadata->'amountCents') = 'number' THEN (l.metadata->>'amountCents')::numeric ELSE 0 END), 0) AS "refundNotesCents"
  FROM "XeroObjectLink" l
  WHERE l."localModel" = 'Payment' AND l."localId" = p.id AND l."xeroObjectType" = 'CREDIT_NOTE' AND l.role = 'REFUND_CREDIT_NOTE' AND l.active
    AND upper(trim(coalesce(l.metadata->>'status', ''))) NOT IN ('VOIDED', 'DELETED')
) n
WHERE p.source = 'INTERNET_BANKING' AND p."xeroInvoiceId" IS NOT NULL
  AND h."handBacksCents" - u."undoneCents" + r."cardRefundsCents" > n."refundNotesCents"
ORDER BY p.id;
```

What it counts as paid back, each answered by a refund note when all is well:

- **Completed hand-backs**, except those another note answers: an edit's
  refund hand-back (the edit's own note), a refund request's (the request's
  own note, `INV-PAY-118`), and a bank refund re-confirmed after a void, which
  re-records the hand-back it undid. A "Paid another way" close and a card
  refund shortfall's bank part count: each has its own refund note. A group
  organiser's hand-back has no payment.
- **Completed reviews that refunded the member on a cancelled booking**: each
  queues its own refund note (#3880).
- **Less every bank refund the nightly follow-up undid and nobody has
  re-confirmed** (`undoneCents`: an open or dismissed follow-up), so a void the
  follow-up has handled is not listed for ever. A re-confirmed one stays
  counted, against its fresh note, or the original after **Undo retirement**
  (`INV-PAY-189`).
- **Card refunds Stripe made** (`cardRefundsCents`).

Stated limits, all listing a payment rather than missing one: a link written
before amounts were recorded counts as nothing; a refund of a late capture Xero
never received, or (#4322) of any capture the booking's invoice never received,
deliberately has no note (`INV-PAY-110`); a review refunded by
card counts twice (its task and its card refund), and one the booking was
cancelled after was answered by the edit's note; an edit's Stripe card refund is answered by that payment's refund note, which
this query counts (#3993); a bank or cash hand-back is still a modification
note this query does not read, so check those edits in Xero before raising a
note;
a voided note still waiting for the nightly follow-up, or answered with its
cash kept, is left out of the notes while its refund still counts - leave those
to the refund list and Stuck States.

For each listed payment an officer compares the booking's invoice in Xero with
its refunds and raises a note by hand for any refund whose note was never
raised. Stated limit: a note raised by hand is linked to no payment here, so the
recount still cannot count it, and a later reconcile of the payment's own notes
alerts again; the officer checks the hand-raised note is in Xero and goes on.

*Refunded total below the rows.* Where a listed payment's
`refundedAmountCents` is below its `rowsRefundedCents`, a release before the
floor lowered it, and it stays low: the floor never raises a total, the recount
never adds folded cash, a replay of a stored event recounts the same way, and
the booking repair tool does not run the recount. Nothing here corrects it; the
next refund the app records on the payment resets the total from its rows
(`reconcilePaymentAggregates`, plus any
[correction counted on a paid bank transfer](#a-recount-of-the-rows-keeps-a-counted-correction)). Until then the officer reads the rows' figure as
the cash handed back. Otherwise the refunded total is held at the rows by the
floor.

### A later bank-transfer hand-back gets its own note (#4287)

Owner decision, 22 Oct 2026 (`INV-ADDPAY-043`). A bank-transfer
(`INTERNET_BANKING`) payment's first refund still takes its one canonical
refund note; a payment of any other source is untouched. A cancellation hand-back
completed later is noted on its own task: the completion
(`queueCancelledBookingHandBackNoteInTransaction`) asks
`cancellationHandBackNotedOnItsOwnRecord`, and where the answer is yes it
queues the note with `paidAnotherWayTaskId` set to the task, beside the
`handBackTaskId` it already carried (#4162). That is the per-record route a
"Paid another way" close, a card refund shortfall and a re-confirmed bank
refund already take, so the key, the sizing (`readPaidAnotherWayCloseShare`:
the task's amount less its own notes), the dedupe, the Xero key after a void
(`INV-ADDPAY-041`), the retry and the `perDelta` link are theirs, unchanged.

The answer is yes when:

- **the payment already has its canonical note**, linked
  (`findCanonicalPaymentRefundCreditNote`) or on its way - a canonical create
  row still PENDING, RUNNING or FAILED, or one whose payload cannot be read
  (taken as on its way: a wrong "own" is harmless, a wrong "canonical"
  absorbs). A queued row is not linked yet. Without this branch two hand-backs
  of the same amount completed close together would both take the canonical
  route under the same key (`payment:<id>:refund-credit-note:<amount>:v1`),
  and the second's enqueue would dedupe into the first's row: one note for
  two refunds;
- **or the payment has any STRIPE transaction row, in any status (a wrong
  "own" is harmless), or a card refund row.** Once a card refund is recorded, the payment's refund-note cash is read
  from the card refunds (`resolveStripeCashRefundEvidence`, provider ledger),
  which leave the hand-back's bank cash out, so a canonical note sized against
  that cash when it runs would floor at nothing - the "payment-wide figure
  floors at 0" the blueprint names. The charge row is asked, not the refund,
  so a card refund landing between the completion and its note's run cannot
  shrink the note;
- **or the booking has account credit from late cash (ALP-1117).** A canonical
  note is sized as the refunded total less the booking's account credit, but
  that credit was never in the refunded total, so it would come off this
  hand-back. $120 credited and then $180 paid back would send a $60 note; on
  its own task the note is $180. The credit's own note is separate and unchanged.

**Its cash counts beside its note.** A hand-back noted this way is noted bank
cash in `readPaidAnotherWayCash`, as a close is. Without that, on a payment
with card refunds its note would sit in the coverage a card note is sized
against with no cash beside it, and a card note raised after it - a retry of
the cancel's card note, say - would be closed as covered and never reach Xero.
A hand-back whose note is the canonical one, or that has none, is not a record
there at all. It counts only while its refund stands: once Xero voids its note
and the #4162 nightly undo reverses its `BANK_REFUND` line, the task stays
COMPLETED but its undo's follow-up names it (`originalTaskId`), and the
hand-back counts, and sizes its own note, at its amount less every such
follow-up's - nothing, for a whole undo (`standingHandBackCents`). Counted
forever, it would read as noted cash no note answers and shrink every later
card or canonical note by it.

**A re-confirmed refund counts too (#4315 item 2, handled here).** When the
treasurer re-confirms the follow-up, its refund is recorded again with its own
note - a fresh one keyed on the follow-up, or a hand-made one linked to it
(`recordedByHand`). That note is in the payment's coverage, so the COMPLETED
follow-up is noted bank cash beside it once a note row names it (in any
status) or, for a follow-up, once a hand-made note is linked to it; and a
hand-made note covers it in its share. The cash reader thus has three terms
beyond the hand-back rule's record: the follow-up as a record, the netting
(`standingHandBackCents`, for both kinds), and that hand-made cover. It nets the same way: a second void of its note, undone, names the
follow-up as `originalTaskId`, and it counts nothing. A DISMISSED follow-up
(the transfer bounced) counts nothing. Each refund counts once: the original
nets out what the undo took back, and the follow-up counts only its own. Every
reader of this cash moves with it - the refund-note cash
(`resolveStripeCashRefundEvidence`), each record's share and the payment's
uncovered closes (`readPaidAnotherWayUncoveredCents`), the void scan's card
cash, the capacity-race check (`noteMayCover`), and through the cash the link
repair and the hardening report.

**Locks.** The decision is read inside the completion, after
`applyLocalRefundAllocation` has taken the Payment row lock (#4217), so a
second completion on the same payment reads only after the first has
committed its row. No new advisory key: the note's key is the task's. The
order is pinned by `manual-refund-task.test.ts` (allocation, then decision,
then enqueue, on one transaction) and `payment-lock-before-rebuild.test.ts`
(the allocation's first statement is the lock).

**Readers.** The inbound recount, the coverage sum
(`sumRefundCreditNoteCoverageCents`) and the gap reader
(`readRefundCreditNoteGap`) count the note through its link like any other, so
a payment whose refunds all have notes shows nothing uncovered, the #4162 floor
raises no alert once each note's own Xero event has been reconciled, and the
#4230 deploy note does not list it. Until the note is in Xero the alert is
true, as for any refund whose note has not landed yet.

**Never for a historical refund** (owner, 22 Oct 2026). Only the completion
asks, as it records the refund; nothing re-asks for a hand-back already
completed. A refund an older release folded keeps the officer's hand-made note
and the #4230 deploy note's list.

**Deploy, the switch window and rollback.** No schema change and no
migration. Two limits hold wherever the older release runs beside rows the new
one wrote - during the blue/green switch window, and after a rollback:

- **The older release's worker cannot run a per-task hand-back row.** Its
  `readPaidAnotherWayCloseShare` matches no plain hand-back, so it refuses the
  row ("is not on this payment") and the row stays FAILED, with no note in
  Xero. Once the new release serves alone - after cutover, or after rolling
  forward again - re-queue those rows from the failed-operations panel
  (**Retry in background**); the new release raises each note, sized on its
  task.
- **The older release does not count a per-task hand-back's cash beside its
  note,** so on a payment with card refunds a card note it raises in that time
  can be closed as covered. Check such payments in Xero afterwards.

On rollback the older release folds a later hand-back again; notes already
raised per task stay valid in Xero and every reader still counts them through
their links.

**The card writers: #4312.** A refund request's card part, the webhook's
card-refund delta and a late capture's note were stopped here for the owner,
because none could be keyed and sized on a record of its own with the
per-record routes that existed: a card refund's `PaymentRefund` row names no
refund request, an approval whose card refund goes to the recovery queue has no
row when its note is queued, and sizing by capture would count again a refund an
older canonical note answered. The owner approved a blueprint on 24 Oct 2026,
built as the next section describes.

The nightly self-heal never reaches the branch: its list
(`getRefundsMissingXeroCreditNotes`) reads card payments only (#4022). Pinned
on real PostgreSQL by `xero-bt-per-refund-notes`, beside
`xero-bt-recount-handbacks` and `xero-bt-card-refund-notes`. The routes around
that filter - a payment whose source changes later, the other hand-back writers
and the repair tool's queue action - were traced for #4239 against `main @ 9f47c7783`
(25 Oct 2026), and none reached a card note then; no test enforces that
([`../reviews/2026-10-25-xero-self-heal-bank-hand-back-routes.md`](../reviews/2026-10-25-xero-self-heal-bank-hand-back-routes.md)).

### A card refund on a bank transfer gets its own note (#4312)

Owner decision, 24 Oct 2026 (`INV-ADDPAY-047`). On an `INTERNET_BANKING`
payment, a card refund - an edit's card capture refunded by an approved refund
request, a refund made in the Stripe dashboard, or a late capture's refund - gets
a Xero refund note of its own, keyed on its `PaymentRefund` row: the payload
names it (`cardRefundId`, its `stripeRefundId`), and the note answers the
refund's amount less what its own notes already cover
(`readCardRefundNoteShare`, read by the enqueue and the note's execution alike).
It never takes the payment's canonical pointer: its link is `perDelta`, like a
hand-back's own note (#4287). The note credits the payment's invoice, or for a
late capture its receipt, and settles as a card refund (`INV-PAY-101`). One key
serves the outbox row and Xero (`cardRefundNoteKey`: the refund, its own notes'
cover, and after a void the voided notes of its own, `INV-ADDPAY-041`), so two
writers asking for one refund at once collide on one row.

The charge-backed recovery preflight (#4359, `INV-PAY-145`) can now record a
refund before `charge.refunded` arrives. Both use
`queueRecordedCardRefundNotes` for the same late-capture, receipt and ordinary
refund-note routing. The first recorder queues the existing correction; the
later delivery deduplicates it. A dashboard hold does not adopt that refund as a
debt's answer or change its note's sizing.

**Who asks, and when** - each writer, where it first knows the refund
(`card-refund-own-note.ts`):

- **A refund request's approval** (`refund-requests/[id]`,
  `queueRefundRequestCardNotes`) asks for each refund its inline attempt made
  (the plan's `madeRefundId`s). What went to the recovery queue is asked for by
  the **recovery replay** as it makes each refund - on any outcome of that
  attempt, a refused or failing later slice included
  (`replayNotingEachRefund`, which reads each Stripe call's refunds as it
  returns or throws, so an error the replay raises afterwards - re-planning
  the row, say - cannot hide them), so a refund that did not exist at
  approval still gets its note. The approval records on its recovery row that
  it left the notes to the refunds: the row's Stripe key prefix, the one the
  replay sends under anyway (`notesEachRefund`). A row an older release wrote
  carries none - that approval queued the card part's note itself - and its
  replay asks for nothing (`refundRequestRecoveryNotesEachRefund`). On a card
  payment the approval's one per-delta note is unchanged.
- **`charge.refunded`** (`queueWebhookCardRefundNotes`) asks only for a refund
  its own sync is the first to record (`newlyCountedRefundIds`; such a refund
  also runs the late-capture checks when the refunded total did not move), sorted by the
  Stripe metadata every app door stamps (`cardRefundDoorOf`): a refund with
  none - made in the Stripe dashboard - gets its own note here, in full; a
  refund request's is left to its approval or replay; one the recovery replay
  sent again for a refund Stripe failed later never enters the delta (below);
  any other door's stays in the delta, queued as before, which converges on
  that door's own note.
- **Any other recovery replay** (`queueAnsweringRefundNotes`) asks for each
  refund it makes of a late capture - handed to the capture's note, as
  `charge.refunded` hands it - and each re-send the rule below notes on its
  own record.
- **A late capture's note** (`noteLateCaptureRefunds`) keeps its one ask per
  capture and splits it (`planLateCaptureCardNotes`): each refund made since the
  cutover is asked for on its own record, naming the capture, oldest first; the
  older refunds keep the capture's one note. A capture-wide note that already
  answers more than the older refunds takes the excess off the own asks, so no
  refund is noted twice.

**A refund sent again for one Stripe failed later (#4104).** The failed
refund keeps the note it took while it counted, and #4104 meant that note to
answer the money once it goes back. So the refund the recovery replay sends in
its place is sized less the failed refund's own notes
(`readFailedRefundsAnsweredBy`, in `readCardRefundNoteShare`): normally it
raises nothing.

- **Which refund answers a failure is the replay's own record, and nothing
  else.** The replay sends a slice for the failures it owes
  (`cardRefundSliceFailedRefundIds`: a row of its own's key,
  `card_refund_failed_later_<refund>`, or a re-planned slice's
  `failedRefundIds`) and, once Stripe answers, marks that slice with the
  refund Stripe made (`madeRefundId`, `refundPlanOrRetryRefusals` - on success
  as already beside a refusal). The mark is compare-and-set on the plan the
  attempt sent from, never on its hold of the row: Stripe's answer under the
  slice's key is a fact whoever holds the row, so a late attempt the reaper
  already moved to FAILED still marks it, while a re-plan in between changes
  the plan and wins. That refund
  answers the slice's failures (`cardRefundFailuresAnsweredBy`). No charge,
  amount or time is read: a refund no slice is marked with - one made in the
  Stripe dashboard, whenever - answers nothing and is noted in full, unless an
  exact answer (INV-PAY-176) has marked the slice with that refund id, in which
  case the note share treats it as the answer. Undoing that answer after its row
  closed queues and reverses no note: the dashboard refund really left Stripe,
  so its card note stands, and a later "Paid another way" writes its own. So a
  dashboard refund made while the row still waits, and the replay's re-send
  after it, are two refunds with two notes' worth of credit: $80 in Xero for
  $80 refunded (the member was paid twice, #4359).
- **A re-send Stripe failed too passes on what it answered.** The slice marked
  with it lists its own failures, which join the next re-send's answer; a slice
  re-planned while its row is open lists the failed re-send beside the earlier
  failures instead. Each failure is listed on one slice, so its note answers
  one refund.
- **One rule, both writers.** A re-send is noted on its own record when one of
  its failures was (`ownNoted`); when none was, their fold in the canonical
  note answers it and it is noted nowhere. It never enters the canonical delta,
  whose payment-wide gap would hand it another refund's share. The replay asks
  once it has marked the slice; `charge.refunded` asks the same rule for a
  marked one. One it records before the mark - Stripe's answer reached the
  webhook first - is known by the unmarked re-send it could answer
  (`pairResendRecordedFirst`): a slice sent for failures, on its charge for its
  amount, of a row whose runner sends exactly its metadata
  (`carriesCardRefundOperationMetadata`), raised before it. A row that will
  replay the slice is left to: the retry reads the same refund back under the
  same key, marks and asks. A dead row is never replayed, so its one such
  slice is marked there and the rule applied. A failed-later row's refund also
  says so in its metadata (`CARD_REFUND_FAILED_LATER_REASON`), and is never
  the delta even when no slice is found.

Late captures keep their capture's sizing.

**Never for a historical refund.** Only a refund Stripe made since the cutover
marker migration finished on the install
(`20261122010000_bt_card_refund_notes_cutover`, a `SELECT 1`;
`madeSinceCardRefundNoteCutover`) qualifies, read again when the note runs; if
the marker never finished, none does, and the approval takes the payment's one
note for its card part and marks no recovery row (`notesEachCardRefund`), as
before. A refund made before it keeps what an older release gave it - the
canonical note, a fold, or the officer's hand-made note - and stays on the #4230
deploy note's list. The marker's own finish is the cutover
(`readMigrationFinishedAt`): rolled back and applied again, it moves to the new
finish; dropped by a squash, every refund reads as made before it
([marker migrations](../BLUE_GREEN_MIGRATION_POLICY.md#marker-migrations-are-never-squashed)).

**Readers.** No new term anywhere. The coverage sum, the gap reader and the
inbound recount count the note through its link, so a payment whose refunds all
have notes shows nothing uncovered, the #4162 floor raises no alert once each
note's own Xero event is reconciled, and the deploy note does not list it. The
card refund is cash evidence through its row (`resolveStripeCashRefundEvidence`)
and its note is coverage, so the hand-back cash reader (#4287,
`readPaidAnotherWayCash`) neither counts it nor is squeezed by it. A voided card
note goes to a person on Stuck States (`card-refund`) and is never matched by
amount to a bank refund and undone (`bank-refund-void-scan.ts`).

**Locks.** Enqueued outside any transaction, as these writers' notes always
were; the collision on one row is the outbox's partial unique index on an
active correlation key. No Payment row lock is taken (nothing here writes the
Payment row) and no new advisory key.

**Deploy, the switch window and rollback.** No schema change; one marker
migration. A card refund's own row carries no watermark, so a previous
release's worker - in the switch window, or after a rollback - runs it as the
one note it would have folded into: closed as covered when the payment has its
canonical note, else raised for the refund's amount as that note. Either way the
older release folds again; notes already raised per refund stay valid and are
still counted through their links, and its rewrite of the row's payload drops
`cardRefundId` but not the key, so the row is still found as the refund's own
(`cardRefundNoteRowsWhere`, `cardRefundIdOfNoteRow`). UPGRADING carries the
read-only query that lists the late-captured payments' refunds made while the
previous version served, from the `PaymentRefund` rows, each with the note of
its own this release raised or may still raise, or with none yet.

Stated limits:

- **The switch window, and any period after a rollback.** A late-capture refund
  the previous release recorded after the marker finished, and folded, can be
  asked for again by that capture's note under this release (a credit-back, or a
  later refund of the same capture) and given a note of its own, beside any
  note an officer raised by hand: nothing here records a hand-raised note, so
  it does not stop this release's. The UPGRADING query lists those refunds, run
  with the time this release last began serving alone - with no row yet until
  the next event asks for the capture, and leaving out a failed row a retry
  already raised - and the officer voids a hand-raised duplicate once the app's
  note is in Xero.
- **A refund appeal's card part waiting in the recovery queue when the previous
  release takes over** - after a rollback, or while it still runs the recovery
  job during the switch - gets no note: this release's approval left the note to
  the refund, and the previous release's replay raises none. The #4230 deploy
  note's query lists the payment for a note by hand.
- **A dashboard refund that settles a row Stripe gave up on is noted in
  full.** A re-send that failed too is owed by a row raised dead
  (`raised-dead`), which is never sent again; the treasurer is told to pay the
  member another way and close it as "Paid another way". A close no card note
  covers is sized by the task less its own notes. When the failed refund's
  card note covers some of the close, the close queues a Stripe reversal for
  the covered cents and a bank note for the whole amount (`INV-PAY-151`). A refund made in the Stripe dashboard
  instead is linked to nothing the app made, so it gets its own note and the
  failed refund's note still stands: Xero credits that amount twice until an
  officer voids one (owner decision, 25 Oct 2026). #4361 plans the automated
  design for this family of cases, #4359 included.
- **A dead refund out of a group organiser's card, closed as "Paid another
  way", is noted on each joiner's invoice** (#5267, owner decision 20 Nov 2026;
  `INV-PAY-153`). A group the organiser paid for by card has one invoice per
  joiner, so each joiner's close record takes the same bank-transfer note,
  planned and keyed as any close's: a per-joiner refund one record, an old
  whole-group refund one per joiner (`:child:<booking>`), whose notes add up to
  the bank refund. A joiner with no invoice in Xero gets none, as any close.
  No officer is emailed. Closes made before this release were left to an
  officer by hand, and no code revisits them. An old whole-group close from
  then wrote no record, so the nightly check can read its bank money as card
  cash and raise a card note beside the officer's: the release note asks
  officers to check and void one.
- **A re-send whose final attempt loses its answer after `charge.refunded`
  left it to that attempt is noted by nobody.** The webhook defers to a row
  still mid-attempt; when that attempt's answer is lost (a timeout, a crash the
  reaper finds) and its retries are spent, no writer reads the refund again,
  and no refund row stores the slice's key or Stripe metadata to pair it from.
  So too a re-send that several dead rows' slices could each be, and one that
  a live row's slice and a dead row's could each be: it is left to the live
  row's replay, which marks its slice with the refund it makes itself, so when
  it was the dead row's it is marked by nobody (the webhook logs both). It is
  usually money-neutral in Xero: the failed refund's own note already answers
  it. Where it is not - the failure's note was partial or voided - it surfaces
  only when a note on that payment next changes in Xero. #4361's stage 3
  (exact answers) closes it.
- **A voided failure note is not asked again.** When Xero voids the note of a
  refund Stripe failed later, the re-send it answered was sized less it, and
  nothing asks for the difference: Stuck States lists the void (`card-refund`)
  and its copy tells the officer to check whether the re-send has a note of its
  own for its full amount, and raise what is missing by hand.
- **A crash after Stripe answered and before the note was queued** loses the
  note, as it always did; the #4162 floor's alert and the deploy note find it.

### Stripe refund notes cover cash evidence, never the mirror (#2902)

`Payment.refundedAmountCents` deliberately mirrors BOTH refund dispositions —
cash returned through Stripe AND cancellation/booking-modification value held
as member account credit (`applyLocalRefundAllocation` runs on the credit
paths so a later cancel cannot refund the same cents twice, #1031). It stays
authoritative for settlement and conservation maths. It is therefore the
WRONG input for deciding whether a Stripe cash-refund credit note should
exist in Xero: an account-credit-only cancellation used to read as a missing
Stripe refund, and the daily self-heal minted a fictitious
`REFUND_CREDIT_NOTE` plus a refund payment against the Stripe bank account
that no provider transaction backs.

INV-PAY-050 binds every refund-note surface to
`resolveStripeCashRefundEvidence` (`src/lib/stripe-cash-refund-evidence.ts`)
instead: `PaymentRefund` cents excluding only `failed` and `canceled` rows when
the payment has ledger rows (recorded before enqueue on every modern cash path,
so stepped refunds sum naturally, #1162/#1354), else the pre-ledger fallback of
the mirror minus the booking's account-credit disposition. That exclusion list
is deliberately the mirror's own, so a refund Stripe has accepted but not yet
settled keeps counting as cash (owner decision, 21 Aug 2026). Bound surfaces: health detection
(`getRefundsMissingXeroCreditNotes`, which also reports the cash figure), the
self-heal enqueue amount and the STRIPE enqueue cap
(`enqueueXeroRefundCreditNoteOperation`), the execution-time delta recompute
in `createXeroCreditNote` — which completes an already-queued fictitious
operation WITHOUT billing Xero — and the #2901 repair's coverage target
above. Three stated limits. Two are fail-safe — they can only UNDER-state cash,
so the pipeline under-flags a genuine refund note and never mints one: a payment
refunded partly before and partly after the `PaymentRefund` ledger existed
resolves from its partial ledger rows; and the legacy fallback subtracts the
booking's WHOLE account-credit disposition from each per-payment mirror,
because `MemberCredit` records only the source booking — no per-payment
attribution was ever persisted, so on a rare multi-Payment booking mixing a
genuine pre-ledger cash refund on one payment with an account-credit
disposition on another, the cash payment's note is under-flagged (the
repair's dry-run report still shows the divergence for manual review). The
third is NOT fail-safe in that direction and is the deliberate cost of counting
in-progress refunds: a refund Stripe has accepted but later `failed` counts as
cash between those two events, so the note can briefly OVER-state. It is
bounded — `cashRefundCents` stays clamped to `refundedAmountCents`, so the
overstatement can never exceed what was actually refunded — and the next
reconciliation run corrects it once the row lands on `failed`. It was chosen
over the alternative, which under-states every still-settling refund and is
both more common and harder to notice.
Fictitious notes minted BEFORE #2902 are found by the dry-run report above
and cleaned through the same operator void-then-apply loop.

Admin triage complements this: the failures overview groups FAILED operations
into actionable states (retryable, requeued, manually resolved,
non-replayable), the health snapshot lists paid bookings missing invoices
(decided by the one invoice-evidence rule in `xero-booking-invoice-evidence.ts`
— the payment's stored invoice id or an active `PRIMARY_INVOICE` link — read in
its set form, never by the invoice operation's status, so a create that failed
after Xero accepted the invoice is not listed, and a booking is listed only
when its records hold neither; #3001/#3467) and
refunds missing credit notes (flagged when the provider-backed CASH refund
evidence — never the refunded-amount mirror, #2902/INV-PAY-050 — still exceeds
the cents already covered by active refund credit notes, so multi-note refunds
are handled and account-credit-only cancellations are excluded; one set-based
read first drops payments whose active links' recorded amounts, less any live
card-refund reversal invoice (`INV-PAY-151`), already cover the refunded
mirror, so the per-payment reader runs only on open or unclear gaps, #4936), and
per-record activity shows the ledger for one booking/payment/member.

Owner-substitution alert (operator runbook): when a booking request's held owner
is no longer a valid non-login contact at conversion, the accept substitutes a
fresh contact rather than failing the requester, and the invoice bills that fresh
contact instead of the intended organisation. This raises the
`admin-owner-substitution` admin email alert (gated by the "Xero sync errors"
preference) alongside a durable `booking_request.owner_substituted` audit row.
On this alert the finance admin reconciles the invoice's Xero contact: repoint the
booking's invoice from the newly-created contact to the intended organisation in
Xero (and archive/merge the stray contact if appropriate). The alert names the
booking request, the booking, the intended vs. substituted contact, and the
substitution reason to guide the fix.

Expanding an operation in the admin Xero operations panel shows a plain-English
summary by default instead of raw JSON (#1448). `summarizeXeroOperation`
(`src/lib/xero-operation-summaries.ts`, a framework-agnostic pure module the
client panel imports) keys on `(entityType, operationType)` plus payload-shape
sniffing: it reads `requestPayload.queueType` when it is still present
(PENDING / failed-before-dispatch rows) and otherwise recognises the persisted
Xero request/response shapes (invoice, credit note, allocation, managed
contact-group sync). It builds facts from data already run through the
object-level `redactSensitiveJson`, so a summary can never surface a value the
redacted raw view would mask, and money is formatted only through the shared
`formatCents` helper (integer cents; Xero decimal dollars are converted to cents
first). Unknown or unmapped shapes return `null`, and the panel falls back to
the redacted raw request/response JSON exactly as before. A per-row **Show raw
JSON** toggle reveals the same redacted `<pre>` blocks for any mapped row.

### Credit-sync drift checker (#2501, read-only, detect-and-warn)

The owner's #2483 decision split the unpaid-confirmation credit problem in two:
the member-facing email nets applied account credit from **BookingApp's own
ledger** with no wait on Xero (delivered under #2483), and a **separate checker**
keeps that local ledger and Xero's live invoice allocations in sync, warning
admins whenever they drift. That split is what makes the local computation safe —
a manual Xero-side edit that diverges from the local ledger surfaces to an admin
instead of the two silently disagreeing. This checker is that separate half.

**Module:** `xero-credit-sync-checker` (`reconcileXeroCreditSync`).
**Cron task:** `credit-sync` (`xero-cron-runner`), recorded as
`xero-credit-sync-check`; scheduled in-process daily at 02:45 NZT (and runnable
via `POST /api/cron/xero?task=credit-sync`).

**What it reconciles, per booking (integer cents throughout):**

- `localStampedCents = |Σ stamped BOOKING_APPLIED rows|` — the applied credit
  BookingApp believes it has already allocated onto the club's Xero invoice
  (the rows whose `xeroCreditNoteId` is set). This is BookingApp's *known
  credit*, the same quantity `deriveBookingAppliedCreditCents` gives the #2483
  email.
- `xeroCreditedCents = round(invoice.amountCredited * 100)` — the credit Xero's
  live invoice actually shows allocated (read via `getInvoice`).
- **A cancelled booking** keeps its applied rows whatever Xero does afterwards
  (`INV-PAY-194`). It is compared as any other, except that the notes the inbound
  sync recorded on it count beside the stamped ones, and the checker is quiet
  where Xero stands at exactly a position officers were told of
  (`xero-cancelled-credit-told`) and the allocations the app has recorded total
  the same. Without that second condition, a removal told, put back, then made
  again with its event lost would be hidden by the first alert. A position is told only when every alert since
  Xero last matched the applied credit was sent or waits in the email retry, and
  the first of them started from the applied credit. A change whose alert is still
  owed, or was given up after 7 days, is not told, so the checker reports it. The
  records of what was told are never deleted by age. A cancelled booking with no
  stamped row had its notes allocated after the cancel, so Xero is compared with
  the credit the club kept that credit notes may hold, not all that was applied.
  A partial put-back after a told removal is reported each day until it is put
  right: the invoice is short, and no alert named that amount.

The scan universe is the stamped-credit population — the only bookings
for which a Xero-invoice allocation is provably expected — and any cancelled
booking with a change officers were not told of, which may have no applied row. Applied credit that
was never stamped (e.g. card-netted credit that reduces the charge rather than a
Xero invoice) is deliberately out of scope, because separating it from a stalled
IB allocation needs the payment source, and the stalled/failed-op class is
already covered by the reconciliation `report` task.

**Drift-warning contract (`admin-credit-sync-drift`, content-only, gated by the
"Xero sync errors" preference):**

| Finding | Fires when | Reported amount |
| --- | --- | --- |
| `missing_in_xero` | `xeroCreditedCents < localStampedCents` | shortfall = `localStampedCents − xeroCreditedCents` |
| `excess_in_xero` | `xeroCreditedCents > localStampedCents` | excess = `xeroCreditedCents − localStampedCents` |
| `no_invoice` | stamped credit but the payment has no linked Xero invoice | the whole stamped amount |

The email names the member, booking, invoice (deep-linked, org-stamped at send
time per #2314) and the exact per-note breakdown, and states plainly that
nothing was changed — it is a warning, never an auto-correct (the owner asked
for a warning; auto-correcting would risk masking the very regression the
checker exists to surface, cf. the #1547 alert-only rule). The checker stays
that way. The one narrow exception to "warn, don't correct" lives elsewhere:
a credit note spent in Xero outside the app converges the ledger from the
allocation worker (owner decision, 17 Oct 2026; see "A credit note spent
outside the app" below).

**Safety posture (Critical — Xero + money):**

- **Read-only.** Mutates no financial state.
- **Fail-safe.** A Xero read failure (outage, rate-limit, degraded payload)
  **defers** that booking — it never emits a false-drift warning; a booking with
  an in-flight allocation/deallocation op (`entityType ALLOCATION`, PENDING or
  RUNNING) is deferred too (a transient window, not drift). Only a settled
  mismatch warns.
- **Breaker-friendly.** The `getInvoice` read passes `armTransientBreaker:
  false` (#2394/#2423): a reconciliation read must not arm the process-global
  transient-outage breaker and take invoicing/sync/webhooks down. It still
  *respects* a breaker armed elsewhere (`withXeroRetry` refuses up front), which
  simply defers every booking that run.
- **Idempotent + quota-safe.** Re-running produces the same findings. A
  *complete* pass (every scanned booking checked, none deferred, not truncated)
  throttles real Xero work for ~20h off the `CronJobRun` history — no schema and
  no per-booking state — so a persisting drift warns at most ~once/day and a
  frequent `all` schedule cannot exhaust the daily Xero quota. A pass that was
  truncated or deferred is **not** complete, so it does not throttle and the next
  run retries.

### Invoice line rounding (#1163, #1231)

Issue #1163 was a 1–2 cent Xero invoice drift. The pre-#1231 line builder
grouped a guest's nights into contiguous **date** runs only and billed each run
as `quantity: nightCount, unitAmount: round(totalCents / nightCount) / 100`, so
a run that mixed nightly prices (a season boundary, or locked-vs-re-priced
nights) could not represent its exact cent total. The legacy no-per-night path
drifted the same way whenever a guest's price did not divide by the night
count. **PR #1231 fixed it for new invoices**: `buildInvoiceLineItems` builds
its lines with `buildGuestInvoiceLines` (`booking-guest-invoice-lines.ts`),
which splits every run to a single price, so
`perNightCents * nightCount === totalCents` by construction. The legacy path is
exact too: it splits the guest's total evenly over the nights
(`evenlySplitCents`) and runs the result through the same split. A guest
holding a night whose price is not known (`BookingGuestNight.priceCents` is
`NULL`, a night a parked edit committed without valuing, #3170) has their
per-night detail dropped and is billed on the whole-stay legacy path.

Only `buildInvoiceLineItems` carried the drifting pattern, through both its
callers: per-booking invoices and `xero-group-settlement-invoices`. The
entrance-fee builder emits single `quantity: 1` exact-cent lines and cannot
drift. Since #3530 the supplementary and modification-credit-note builders may
carry itemised `quantity: n` lines, but each is a stored line whose money is
`sign × unitCents × quantity` by the parser's rule, and a set that does not sum
to the document's figure is refused as a whole (`INV-MOD-058`), so those
documents reconcile to the cent by construction.

The read-only audit that flagged invoices issued before #1231
(`xero:audit-invoice-rounding`, #1318) served only clubs that ran `v0.9.0` or
earlier and has left `main` under the one-off retirement rule
([`UPGRADING.md` → Principles](../UPGRADING.md#principles), #5404). It remains in
the `v0.14.0` tag, with its instructions in this file there under "Historical
rounding-drift audit (#1318, read-only)"; it was not tested against any later
schema.

### Stored promotion build-up on a booking invoice (#3277)

The per-booking invoice keeps its established line shape: gross stored
guest/night lines from `buildInvoiceLineItems`, followed by one booking-level
signed promotion line. Before a non-zero promotion line is sent, the create path
loads the canonical recorded build-up and verifies its aggregate against
`Booking.promoAdjustmentCents`. A byte-identical recorded aggregate is sourced
as `STORED`; missing history or a disagreement uses the existing headline under
an explicit compatibility fallback, so the invoice amount does not change. The
source, reason, stored cents and current cents are recorded in the existing
`XeroSyncOperation.requestPayload`; no provider call is moved into a database
transaction.

This verification is deliberately booking-wide. Inexact provenance on one
night does not prevent a reconciling aggregate promotion line from being
verified. It does not change group-settlement invoice totals; the combined
group invoice carries each child's promotion line since #3642.

### One promotion line per promo code (#3828, `INV-MONEY-040`)

A booking may carry several promo codes (#3492), and the treasurer reconciles
each on its own line. `xero-promo-adjustment-lines.ts` plans the promotion
lines of a per-booking invoice and of each group-settlement child:

- **One code, or none:** the single line, unchanged in description, `taxType`,
  quantity, signed amount, coding and operation payload.
- **Several codes:** one `Promo adjustment - CODE` line per code with a
  non-zero adjustment, in the booker's order, each coded by
  `resolvePromoLineCodes` for its own code, at that redemption's recorded
  build-up. The operation's `requestPayload.promoLines` records the split.
- **Fallback:** when a code's rows do not reconcile to its redemption
  (`CODE_BUILDUP_NOT_KNOWN`) or the codes do not sum to the verified aggregate
  (`CODE_LINES_DO_NOT_SUM`), one aggregate `Promo adjustment - A, B` line at the
  generic promotion coding, with the reason in `promoLines`. The invoice total
  never depends on the split.

The invoice-update path passes every line whose description starts
`Promo adjustment` through untouched, so a several-code invoice keeps all its
promotion lines. Edit documents code each stored `PROMO_DELTA` by the code it
names (`INV-MOD-058`); a code the edit released is looked up by code. A
several-code edit whose per-code changes do not add up stores one line naming
no code, coded generically. Where the booking held several codes before the
edit, each line also records them (`codesBefore`), so a booking that lost every
code is still coded per line once the released redemptions are deleted; a lone
line without it on a booking with no code left is coded generically, as a
one-code booking's removal always was (`INV-MONEY-040`).

Stage 4 (#3278, `INV-MONEY-031`) also derives the complete booking-money
reconciliation state from that same coherent booking snapshot before provider
authentication. The state and every ordered reason are retained only in
`XeroSyncOperation.requestPayload` as reconciliation evidence. The object sent
to Xero still contains the established invoice lines and no additional field;
the classifier neither changes an amount nor moves a provider call into a
database transaction. Group-settlement line shape remains outside Stage 4.

That evidence is recorded under two separate keys, because an operation can be
run twice and the two runs observe different things. `moneyReconciliation` is
the state at the moment the operation raised its invoice. When a later run of
the same operation finds the invoice already there, it records what it sees
under `moneyReconciliationOnReplay` instead and leaves the raise-time verdict
untouched — a retry months later must not be able to restate, or to erase, what
was true when the money was invoiced.

### The change fee on a booking's primary invoice (#3750, `INV-PAY-119`)

The change fee recorded on a booking's payment (`recordedChangeFeeCents`) is
the one figure the pay steps collect and the primary invoice bills, in full,
on the one change-fee line (`changeFeeLineItem`). In full because no other
document can have carried it first: an edit's supplementary invoice or credit
note is raised only against an issued primary invoice, and no booking-payment
writer clears that link once set. The combined group invoice bills each
joiner's recorded fee the same way, and the guest-narration merge on an
invoice update never relabels the fee line.

The gap is an invoice built before the booking last changed — an edit
committed while the create was in flight, or a lost response replayed under the
same idempotency key, which returns the original invoice
(`xero-primary-invoice-fee-gap.ts`). Since #3980 it is measured on the
booking's whole worth (`bookingWorthCents`: `finalPriceCents` plus the
recorded fee), not its fee alone:

- **Every writer that settles against the primary invoice claims it**
  (`INV-PAY-136`). A writer that changes the booking's worth and read no
  invoice link raises no document of its own, so it confirms the link is still
  unset with one guarded write on the payment row (`writeEditOnPayment`,
  `booking-primary-invoice-claim.ts`): `updateMany where {id, xeroInvoiceId:
  null}`, carrying its fee increment where it records one and an increment of
  0 otherwise. A count other than 1 refuses the whole change with
  `PrimaryInvoiceRaisedDuringEditError` (409, "please try again"; a
  finished-stay correction says "approve it again"). The error is the
  transient race refusal, so a guest-consent decline or expiry rolls back
  rather than ending BLOCKED. On the retry the change reads the link and
  adjusts the invoice like any edit. The writers: the date change, batch edit
  (and the finished-stay correction through it), guest removal and guest
  acceptance re-price, all through `applyPaymentAdjustments`; the guests
  route's own settle step; the review price re-base, claiming against the
  review closure's own read of the link, so a link saved between the two reads
  refuses the closure; and the school pending-adult naming. The edit doors mark their history row
  `primaryInvoiceSettlement`, with how the edit settled (refund, credit,
  applied credit given back, unpaid-ask offset) and what it asked the card for.
  The credit election changes no price, so it does not claim.
- **Measured at the link.** The create reads the booking and the edits already
  marked, in one REPEATABLE READ transaction (`xero-primary-invoice-read.ts`),
  so the worth it records as built from and the lines it sends describe the
  same booking even if an edit commits between the reads. It saves the
  payment's link with a write guarded on the link being unset and, in the same
  transaction, writes onto its operation's payload what the returned invoice
  billed (its fee lines and its total), the fee the payment held, read back
  under the row lock, the booking's worth read after the row write, the edits
  marked at build, and the Stripe cash recorded against the invoice
  (`primaryInvoiceCashCents`), computed once. The row lock orders the save
  against every claim: a claim made first is in the worth read back, one made
  after is refused. A second save of the SAME invoice (a run reset from stale
  RUNNING and retried, or two runs at once) finds the link already set, stores
  nothing and re-checks from the first save's figures, so an edit properly
  billed against the linked invoice is never measured into a gap. Where no
  figures are stored for it - another writer linked the same invoice first -
  this run's own figures are measured against the worth now, and any gap is a
  task for the treasurer, never billed: edits after that link may have
  adjusted the invoice themselves.
- **The gap is what moved** (`primaryInvoiceWorthGap`): the worth at the link
  less the worth built from, plus the total sent less the total Xero billed.
  The first term is an edit that landed mid-create; the second a replay
  handed back the original invoice. Both totals include the promotion lines.
  A booking whose lines already price it differently from its headline
  (`reconcileBookingMoney`) shows no gap from that, since it is not a race. A
  record written before #3980 is measured on its fee alone.
- **A shortfall is billed on a supplementary invoice**
  (`xero-primary-invoice-gap-anchors.ts`). It is anchored only on an edit that
  landed while the create was in flight: a marked edit the create's snapshot
  did not hold and, where the create's operation replays an earlier one, made
  after that earlier one. An edit the snapshot held is already on the
  invoice's lines; anchoring on it would bill a re-base's or a school naming's
  money (writers that mark nothing) as that old edit's. Of those, the newest
  that moved money (a price or fee change) and has no edit-financial review is
  the anchor - a reviewed edit's own review charge is anchored on it - or a
  correction that routed its fee there (`feeOnPrimaryInvoice`, #3955); none of
  those raised a document of its own. No such edit: the treasurer's task. Its
  lines are the fee recorded since the build as a change fee and the rest as
  price, signed as an edit's are (#1356). It is raised unpaid, like any
  edit's supplementary invoice, unless a captured Stripe payment holds it: the
  primary's Stripe payment is capped (`primaryInvoiceStripeCashCents`) so the
  applied credit the card settle then
  allocates still fits on it — the allocation engine's own ledger figure
  (`cardSettleAppliedCreditCents`, `unallocatedAppliedCents`), never the
  payment's `creditAppliedCents` mirror, which is only the settle's gate. The
  cash left over after the stored `primaryInvoiceCashCents` must cover the
  shortfall. Captured cash that neither invoice takes is logged with both
  figures and recorded on the create's operation (`primaryInvoiceCashShortfall`).
  Any enqueue outcome other than a fresh operation is logged as an error. A
  later reduction that retires the anchor's unpaid card ask reads its money as
  already invoiced, as it reads any ask an edit made with no invoice yet
  (`unpaid-ask-billing-evidence.ts`): its offset is credited by note and never
  invoiced again, since the gap invoice stays open and is not the parked
  invoice the retire cancels.
- **What a gap invoice counts as (ALP-1070).** It hangs on one edit but can
  bill several, so its queued row keeps their list (`billedChangeIds`) beside
  its own amount, and both survive its send. The bank-transfer settle and the
  voided-note alert (`supplementaryBilledCents`) size it the same way: its own
  amount, less any of its edits already counted, and nothing once Xero voided
  it. They differ in when they count one. The settle counts it only once it is
  linked in Xero. The alert also counts one that is queued, failed or made by
  hand (`notYetLinked`), as it does any supplementary invoice. A row queued
  before the list was stored still gives its amount, and its edits are read
  again from the figures stored with the primary's link, else taken to be the
  anchor alone. One queued before #3953 carries no gap mark, so it still counts
  as its anchor's own change.
- **An overcharge is a Xero Operations task** (owner, 21 Oct 2026). An invoice
  billing more than the booking was worth at its link, or a shortfall no
  qualifying marked edit anchors, is not corrected automatically: no credit
  note is raised. The check writes one `XeroSyncOperation`
  (`xero-primary-invoice-review-task.ts`): `entityType` `REVIEW`,
  `operationType` `PRIMARY_INVOICE_WORTH_GAP`, on the booking, FAILED and not
  replayable, with the gap and figures on its payload and a plain-English,
  redacted `lastErrorMessage`. An overcharge's message and figures say how the
  reductions that landed mid-create (marked since the create's snapshot) were
  settled - refund paid out, account credit, applied credit given back, unpaid
  ask taken off - so the treasurer accounts for the refund too; where none
  landed mid-create, they name no settlement. It shows in
  the panel as an active failure, Retry refuses it, and the treasurer closes it
  with **Resolve (fixed in Xero)** (`INV-INT-025`) once they have acted. Its own
  correlation key, one per booking, invoice and direction, means a re-run
  raises no second task and no invoice or credit-note query mistakes it for a
  document's operation. The same task carries two findings about an invoice an
  officer named (ALP-1198, `INV-INT-058`): one found after its booking was
  cancelled, and money already on it that the card payment's reference does not
  match (`PRIMARY_INVOICE_UNMATCHED_CASH`). Both commit with the link. It
  carries three more about a cancelled booking's invoice (ALP-1294,
  `INV-PAY-194`): what is still due on one the cancel overtook, committed with
  the link, a refund whose credit note was refused
  (`PRIMARY_INVOICE_REFUND_NOTE_REFUSED`) and card money the invoice was too
  small to hold (`PRIMARY_INVOICE_CARD_MONEY_LEFT_OFF`). One more is raised by an
  officer's Retry that closed on a payment of the card payment's amount which
  nothing shows is that payment (`PRIMARY_INVOICE_UNPROVEN_CARD_PAYMENT`,
  ALP-1312), before the row closes. The booking-vs-Xero repair pass expects no invoice or
  note of a marked edit's own (`xero-booking-repair-classify.ts`), so it never
  raises one beside the task, nor says the invoice "already bills" an edit that
  landed mid-create.
- **Retry-safe.** A run that dies after saving the link is re-driven through
  the create's "invoice already exists" exit, which re-runs the check from the
  stored figures alone (`recheckPrimaryInvoiceWorthGap`). A shortfall whose own
  invoice is queued, sent, or refused and unmarked is not queued again. One an
  officer marked raises the task instead, unless the mark gave the number of an
  invoice Xero never answered for (ALP-1198) and it still stands in Xero, since
  that invoice bills the shortfall. One withdrawn, or that ended with no invoice,
  is queued afresh (`readQueuedGapInvoiceCovering`, ALP-1257). No
  other edit's queued figure is raised. A task already raised is found, not
  raised again. Where a card payment the primary did not record holds the whole shortfall, the
  task says not to ask the member again (`readPrimaryInvoiceGapCash`). `explainXeroFailure` shows the task's message
  whole, before it matches any wording (`PRIMARY_INVOICE_REVIEW_CODES`). A run that dies after recording its Stripe
  payment but before saving the link re-creates under the same keys; where the
  invoice Xero returns already
  carries that payment (found by its `Stripe <intent>` reference) and the cap
  reaches zero, its `INVOICE_PAYMENT` link is recorded and its amount stored as the
  primary's cash, rather than the cash being skipped.
- **The app sends a shortfall while its task is open** (ALP-1257; owner,
  29 Dec 2026). The task does not stop the invoice; only a person's **Resolve**
  does, for good. What holds the invoice back can end in many places (the outbox,
  a Retry, a cancellation, an officer's mark), so the scheduled outbox task
  (`xero-cron-runner`) first runs `queueShortfallInvoicesNowPossible`
  (`xero-primary-invoice-shortfall-sweep.ts`). It puts every booking with an open
  shortfall task, or one the app closed whose invoice is neither on its way nor in
  Xero, through `recheckPrimaryInvoiceWorthGap`; an invoice it queues goes out in
  the same run. It makes no Xero call and adds no schedule. A run asks about at
  most 25 tasks, those left longest first, so one that cannot be sent yet never
  keeps a newer one waiting. It passes over cancelled and deleted bookings, an
  invoice the booking has since replaced, and a task the app can never bill: one
  with no stored figures, or one no change can carry
  (`noChangeCarriesShortfall`, stored with the task; an older task lacks it and
  takes its turn). Where another invoice may bill part of the
  shortfall, the task stays open. The task says whether the app can still send:
  only where the invoice holding it back is withdrawn before it reaches Xero, or ends
  with none there. Voiding one in Xero does not free the shortfall.
  - **The close** is in the transaction that queues the invoice: no resolver, a
    reason opening "The app sends this invoice itself"
    (`isClosedByAppSendingInvoice`), and the queue row's id on `responsePayload`.
    The panel labels it "Closed by the app, not by a person", and Resolve on it
    is refused 409.
  - **If that invoice then fails**, it waits for its Retry and the task stays
    closed. If an officer marks it, or its Retry, without giving its number, the
    next run opens the task again. If it was withdrawn, skipped, or ended with no invoice, the next run
    queues it afresh and the task names the new operation.
  - **A card receipt refused meanwhile** (`gap-review-task`, or
    `gap-invoice-not-in-xero`) goes back to `PENDING` in the transaction that
    queues the invoice, and is recorded once that is in Xero
    (`additional-capture-receipt-requeue.ts`), or once that invoice's own Retry
    has sent it (`returnReceiptsOnceGapInvoiceIsInXero`, ALP-1328). Left refused,
    Xero would show the member owing money the club holds. While the app may still
    bill the shortfall (`appMayStillBillShortfall`), or its missing invoice may
    still come (`gapInvoiceMayStillCome`: not voided, nor answered by hand),
    a receipt for one of the gap's own changes (`isPrimaryInvoiceGapChange`), or
    one that carried their unpaid balance (`INV-PAY-191`), that would leave some
    over is refused whole, whichever invoice comes
    first: recorded in part it would have ended, and nothing would have recorded
    its rest. It is then split across the invoices in the usual order: the gap's
    invoice before the first one for its own change, after it for another's. Any
    other receipt is recorded at once as far as it fits. So is one held for the
    missing invoice once that is voided or answered by hand (save where that
    invoice comes first and has no active link: refused again), and one held for the
    task once a person has resolved the task (both by its Retry), or where the
    app never bills the shortfall. An officer is told of the rest. One that stored a
    decision, or that an officer marked, stays as it is. Both it and the gap check read which invoice
    is the gap's from one rule (`isGapInvoiceStillBilling`).
  - **By hand:** Resolve first, then bill.
- **Repaired at the attempted payment.** When the Stripe payment write fails,
  the create ends PARTIAL, and the Xero Operations repair records the payment
  that create tried to write (`primaryInvoiceAttemptedCashCents`, stored in the
  same record), read through the same parser as the gap check
  (`xero-primary-invoice-fee-at-link.ts`, sized in
  `xero-partial-invoice-repair-amount.ts`). It never records the invoice total,
  which on a card booking with applied credit overstates the card cash and
  leaves the credit allocation nothing to settle (#4010), nor the stored
  `primaryInvoiceCashCents`, which is floored at an earlier unmatched payment.
  Older records fall back: stored cash before #4010, the total before #3955
  (no `primaryInvoiceBilledFee` record, or one without the cash figure). A
  zero repair amount on a non-zero invoice is reported as taken by applied
  credit, but that path is defensive and effectively unreachable today: every
  create that skips its payment records `paymentSkipped`, which refuses the
  repair. What it may close on, and the one read after it pays, are in
  [the retry's lifecycle](../STATE_MACHINES.md) (ALP-1312). How long live Xero
  repeats an answer naming a payment deleted since is not verified.
- **Limits.** A card capture of the anchor edit's own ask is recorded against
  the gap invoice by the capture's own receipt (#3953, `INV-PAY-139`, the row
  above): the link save queues receipts for captures the primary's cash does
  not cover before the gap check, the gap invoice never pays itself from a
  capture with a receipt row, and the receipt records against the gap invoice
  where the capture's change is one it bills for. An edit on a booking with no payment row has nothing to claim;
  the create needs a payment row to run at all, and the edit is marked, so one
  that commits before the link is still in the worth read back. Only the
  create's save stores figures: the other writers that set the link (the
  inbound "invoice paid" match and its settle, the inbound payment's link, the
  reconcile mirror of a primary transaction's invoice, an operator's field
  repair) take the same row, so a later claim is refused, but an edit that
  claimed just before one of them is not measured. An invoice linked without
  stored figures (before #3955, or by those writers) is not checked; the retry
  warns when its payment records a fee. A record from before #3980 is checked
  for its fee only.

## Booking-page supplementary invoice observations (#4047)

The booking page observes issued supplementary invoices through
`booking-supplementary-invoice-identities.ts` and
`xero-invoice-observation-read.ts`. Discovery covers Booking, BookingModification
and eligible financial-review second asks on ManualRefundTask, using canonical
payload and repair recovery rules. Replayed links are deduplicated. Card receipts
and the organiser's combined invoice never become another member bank demand.
The clearing selector remains narrower because its note does not cover second asks.

Each action authenticates through the existing Xero client, then makes at most
one native JSON GET for 20 scoped invoice IDs. The accounting deadline is five
seconds, active through body consumption via AbortController, with no automatic
retry. Authentication can refresh tokens or wait on its existing lease outside
that deadline; this section streams separately from the ordinary booking content.
`callXeroApi` retains metering and daily/outage gates, and the per-actor
`booking-supplementary-observation` key uses the booking-query limiter.

Amounts use `exactProviderAmountToCents` (`INV-MONEY-001`, `INV-MONEY-003`),
finite non-negative raw input and safe integer cents. Settlement requires raw
AmountDue exactly zero. Missing identities, malformed/contradictory status,
unissued instruments or positive amounts that normalise to zero remain unknown.
Void/deletion retires an instrument, not the debt. All observations are request-local,
dated and shown individually; no cross-batch current total or durable balance is written.

User continuations use an authenticated actor/booking/tenant/revision-bound signed
cursor and reauthorize every action. Current audience, ownership, lifecycle,
card ask, invoice population, module and tenant are re-read around provider waits.
Cancelled/bumped/deleted bookings and unauthorised audiences make no provider read.
Payment routes retain their final guards. No settlement, reconciliation, new lock
key, schema change, historical operation or ledger reader cutover is introduced
(`INV-INT-003`, `INV-LOCK-001`, `INV-LOCK-002`, `INV-LOCK-003`).

## Booking-page invoice, credit-note and statement downloads (#5066, #5292)

With the Xero module on, the booking page offers Xero's own PDF of the
booking's primary invoice and of each credit note raised against it
(`booking-invoice-download.ts`; owner decisions on #5066, 15 Nov 2026, and on
PR #5201, 17 Nov 2026). One offer (`resolveBookingInvoiceOffer`) drives the
page and all three routes, so none can serve what the page does not offer.

- **Which credit notes** (`readBookingCreditNotes`): only notes whose Xero id
  the app holds — active CREDIT_NOTE links on the booking, its payment or its
  modifications in a role that credits the booking (modification, refund,
  refund-request, account-credit and applied-credit remainder notes), the
  refund-note columns on `Payment` and `PaymentRefund`, and the owner's own
  credit lots allocated to the booking (`MemberCreditNoteAllocation`). A note
  any link records as voided or deleted is left out, as is one whose every
  link is inactive. A note an applied-credit slice names is "credit used",
  whatever an older link calls it, and a remainder note is listed only while a
  slice for the booking names it. Organiser-extra notes credit another invoice
  and are not listed. The credit-note route serves only an id in this list.
- **The Xero read**: one `getInvoiceAsPdf` or `getCreditNoteAsPdf` through
  `callXeroApi`, outside any transaction, no retries, no breaker arming, and
  no writes to Xero.
- **The summary** (`bookingInvoiceSummary`) is the page's own figures, not a
  ledger statement: the price (the Payment card's Total), the recorded change
  fee, the ledger's applied credit, what the payment still holds after refunds
  and returned credit (Net Collected's cash rule), and the amount due (now, or
  once a review or pending booking is confirmed). When a reduction was
  refunded only in part, a "kept" row is the one sum that makes the rows
  reconcile: paid = total + fee - credit - due + kept.
- **Not showing the latest change** (`readPrimaryInvoiceUpdateState`): the page
  says so when the latest primary-invoice update failed unresolved, or when a
  credit note for the booking (modification, account-credit or refund note)
  failed unresolved; and that the documents may lag while either is queued or
  running. When the latest update was skipped (`isSkippedPrimaryInvoiceUpdate`:
  by the edit's policy, or by the worker on a paid, credited, voided or
  deleted invoice), no update is queued for that change, and neither of those
  applies, the page says instead that the invoice stays as it was issued. A
  failed credit note outranks a queued one, and both outrank this state.
- **Xero off** (#5066 slice 2). The same offer serves the app's own document
  instead (`GENERATED`, `generatedBookingInvoiceOnOffer`) and makes no Xero
  read; it is never offered while the module is on, so a Xero club has one
  invoice of record. A booking holding Xero documents from when the module was
  on (a primary invoice id, supplementary-invoice evidence or a held credit
  note) gets `ASK_CLUB` with reason `XERO_DOCUMENTS` instead, never a second
  "Invoice". The flags are read strictly (`loadEffectiveModuleFlagsStrict`): a
  failed read offers nothing.
- **A recorded GST-registered period** (#5291, owner decision, 15 Nov 2026). The
  tax anchor (`readBookingTaxAnchorInstant`: when the booking was made, or for a
  group place its organiser's booking) picks the form, from the one schedule
  (`resolveAnchoredClubTax` in `xero-tax-anchors.ts`). A club that never recorded
  a status (the code baseline an absent `"default"` row stands for,
  `clubTaxPeriodIsRecorded`), or a period recorded as not registered, gets the
  "Invoice" with no GST wording. A recorded registered period gets the "Tax
  invoice": the club's GST number (`readClubGstNumber`) and "GST included", the
  sum of the live tax on the booking's posted charge legs
  (`readBookingInvoiceGst`), never split again from the total. That read takes
  the same whole-component match as the Xero invoice
  (`coverBookingInvoiceLines`). Otherwise the booking gets `ASK_CLUB`:
  `GST_NUMBER_MISSING`, `GST_NOT_RECORDED` (no posted charge, as before
  confirmation) or `GST_DIFFERS` (the legs do not carry the document's cents, or
  carry no tax code). Every one of these reads is strict: a failed read offers
  nothing and the download answers 503. See `src/lib/booking-invoice.ts`.
- **The statement** (#5292, which contributor relays on PR #5201, 17 Nov 2026,
  and #5066, 20 Nov 2026, put the statement into; what it holds is the lane's
  choice from the ALP-758 plan, not an owner decision). Beside Xero's invoice (`XERO_INVOICE` only), the page
  also offers one PDF titled "Statement" (`GET /api/bookings/[id]/invoice/statement`):
  the invoice number, the summary's rows exactly as the card shows them
  (`bookingInvoiceSummaryRows` over `resolveBookingInvoiceAccount`), each
  credit note by number and purpose (no per-note amounts), and any "not
  showing the latest change" line. It is rendered in-process from the app's
  records (`booking-statement.ts`, `booking-statement-pdf.ts`, on the generated
  invoice's PDF kit `booking-document-pdf.ts`): no Xero call, no connection
  check, and it says the invoice and credit notes of record are in the club's
  accounts. Payments are the summary's one net row, not an itemised history.
  Same audience, budgets and `404` for every refusal as the invoice; its audit
  row is `booking.statement.downloaded`.
- **Later work.** Any bank details on the generated document wait on #4526.

## OAuth and token lifecycle (supporting flow)

1. Admin hits `/api/admin/xero/connect` → consent URL with a signed state
   cookie (`xero-oauth-state`).
2. Xero redirects to `/api/admin/xero/callback` → `handleXeroCallback`
   validates state, exchanges the code, and `saveXeroTokens` stores the token
   set, recorded as the connecting administrator's act (#3454).
3. Every worker call goes through `getAuthenticatedXeroClient`: if the access
   token is near expiry it claims the refresh lease
   (`refreshInProgressUntil`); the winner refreshes and persists, losers wait
   out the lease and re-read. This keeps concurrency from burning refresh
   tokens. A refresh is recorded as the named `xero-token-refresh` job.
4. `/api/admin/xero/disconnect` revokes and deletes tokens, recorded as the
   administrator's act; workers then short-circuit via `isXeroConnected()` (cron
   records SKIPPED). Saving a Xero client id or secret deletes the tokens too
   (the verify-reset), in the **same transaction** as the credential write.

### Where the tokens are stored (#3454, #3806)

**The tokens** are one row of the encrypted integration-credential store,
provider `xero-oauth`, key `token-set`: a JSON token set encrypted under the
store's own key derivation. Every connect, refresh, disconnect and verify-reset
names its actor, commits its `integration.credential.*` audit row in the same
transaction, and declares what it expected to find (`INV-PRIV-020`). The store
value does not record a `mirror`. A row an earlier release wrote still loads
when `mirror` is a string; a `mirror` that is present and not a string is
rejected. A connection whose store copy is missing, unreadable or malformed, or
names a different organisation from the connection, reads as "reconnect
required", never as connected.

**The connection and the only refresh lease** are the one `XeroConnection` row
(id `default`): no row means not connected. It holds the tenant id, the access
token's expiry and `refreshInProgressUntil`, and no token, ciphertext or key.
Every reader that needs only the tenant or expiry (`isXeroConnected`, the health
check, the setup provider test, setup readiness, the stored financial-year
resolution, config transfer's tenant stamp, the admin cache key) asks
`readXeroConnection` (`src/lib/xero-connection.ts`), so they all read the same
row. Whether the tokens behind it are usable is the token store's
`getXeroTokenReadability`. There is no advisory lock. Inside one transaction
the order is that row, then the credential-store write
(CONCURRENCY_AND_LOCKING.md).

**This release is the drop of `XeroToken`, one window, after R2.** R2 moved the
connection and the lease onto `XeroConnection` and stopped reading and writing
the token columns. It still wrote the `XeroToken` row and kept a trigger so a
#3454 colour staying up during a deploy could not split the rotating refresh
token. This release assumes that colour and the R2 colour are both stopped
before migrate, then drops the trigger, both functions and the table together.
The only copy of the tokens is the credential store. Two connects at the same
moment can still commit the connection row from one grant and the store copy
from the other, because the store write uses `expect: "any"`;
`tokenSetForConnection` reads that disagreement as reconnect-required.

If the auth secret no longer passes the capture gate, the refresh refuses before
spending the token, alerts as "Token Store Unavailable", and the status page
reports Xero as not connected rather than "Connected".

**The token copy is never served from the credential store's cache.** That
cache holds a provider's rows for up to 45 seconds; a refresh token another
container rotated a moment ago would be dead in it. The token store reads the
row through the database on its own (or the lease transaction's) client.

**The wrapped token key is retired.** It encrypted only the old `XeroToken`
ciphertext. This release never generates or reads it, and its next connect,
disconnect or verify-reset deletes a leftover `xero` / `token_key` row.

**Upgrading.** Deploying this release needs the maintenance window in
[UPGRADING.md](../UPGRADING.md). A club already on R2 with a current store copy
sees no change in what a Xero administrator does. Rolling this release back is
stop the new colour, run the migration's `rollback.sql`, and start R2. A
rollback past R2 needs an administrator reconnect; the pre-migrate backup is
the only recovery of the old ciphertext columns.

## Guided setup wizard (#2080)

The operator-facing setup surface at **`/admin/xero/setup`** is a guided,
three-step wizard, built as a **config of the reusable, provider-agnostic
`IntegrationWizard` shell** (`src/components/admin/integration-wizard/`) so
Stripe (C4) and Google (C5) reuse the same shell with their own steps:

1. **Create your Xero app** — portal-mirroring instructions with a shared
   `CopyField` (secure-context-aware, with a select-on-focus fallback for
   plain-HTTP LAN) for the app name, company URL, and the **resolved redirect
   URI** (derived from `NEXTAUTH_URL` via `getOperationalXeroRedirectUri`, so the
   displayed value is exactly what the flow sends).
2. **Enter credentials** — the write-only client id / secret form posting to the
   C1 credentials API (Full Admin only; weak-secret gate surfaced; verify-reset
   drops the connection and re-arms). Supersedes C1's interim
   `xero-credentials-section`.
3. **Connect** — the existing OAuth flow, then confirms the connected
   organisation **name** (via `/api/admin/xero/organisation`, extended to return
   the name and, since #2261, the deep-link short code). Since **#3633** the
   route also returns the organisation's **base currency**, and the step warns
   under the confirmation when it differs from the club's currency. The connect route
   accepts a sanitised `?return=/admin/...` so the callback resumes on the
   wizard rather than the Sync page.

   Since **#2394** a failed organisation read is **shown, not swallowed**. The
   route's `readFailure` classifies it as `disconnected` / `rate_limited`
   (with the Xero limit and any `Retry-After`) / `unavailable`. Those three are
   the only kinds that reflect an answer FROM Xero; the wizard context adds
   three client-only kinds for the cases where nothing was asked of Xero at
   all, and the distinction is load-bearing, because copy on those branches may
   not vouch for the Xero connection:

   | kind | raised by | retry offered |
   | --- | --- | --- |
   | `forbidden` | our route returns **403** — the role has no finance access | no |
   | `signed_out` | our route returns **401** — the session expired | yes (sign in, then press) |
   | `check_failed` | the status read failed, the browser is offline, or the response would not parse | yes |

   `signed_out` is split from `forbidden` deliberately: the status and
   organisation routes resolve to the same `finance:view` requirement, so a
   plain permission denial 403s the status read first and never reaches here —
   which makes an expired session the likelier trigger, and "ask for finance
   access" the wrong advice for it.

   The retry is **manual by design** (owner decision on #2394): it re-runs the
   context load, which asks with `?refresh=1` — the only way past the
   60-second negative cache the failure just wrote. Its cost is **at most one**
   live `getOrganisations` call per press: the read takes no transient retry,
   and while a process-global cooldown armed elsewhere is active `withXeroRetry`
   refuses before any HTTP, so the press costs nothing and returns the
   remaining wait. Nothing auto-retries, so a rate limit is never made worse by
   the wizard.

   **The `?connected=true` marker is consumed once**, by `useXeroWizardContext`,
   which reads it and strips it from the address bar with `history.replaceState`
   before folding the forced read into its own first load. Both halves matter
   (#2394 review, F1). The shell mounts only the ACTIVE step and `goTo` is pure
   client state — no navigation — so the earlier step-level mount effect re-fired
   a forced live read every time an operator walked back to Connect, with nobody
   pressing anything; and because the shell blocks the step until the context has
   loaded, that step-level force always landed *after* the hook's own mount read
   had already gone to Xero, making every connect return cost two live calls
   instead of one. So: an ordinary page load costs no live call, the return from
   Xero costs exactly one, and every later visit costs none.

   Before all this, the wizard context's bare `catch {}`, that one-shot
   post-OAuth `refresh()` mount effect, and a null-name degradation that no
   caller could distinguish from "Xero has no name" combined to pin the step on
   "Confirming the organisation name…" indefinitely after a single blip.

   Three smaller invariants the step now holds, each from the #2394 review:

   - **A cached name never suppresses a failure** (F4). A failed read still
     serves the last known summary, so `name` can arrive beside `readFailure` —
     and the failure class that most often does this is a revoked-in-Xero
     authorisation, which leaves our token row (and `/api/admin/xero/status`)
     looking healthy. The step keeps the name but drops the success styling and
     labels it "the last organisation we saw", so the one failure this feature
     exists to surface cannot render as a green tick.
   - **A repeat failure changes the DOM** (F5). Identical text means React
     mutates nothing and the `role="alert"` region announces nothing at all —
     worst on the daily limit, whose wording cannot change for hours. The
     context carries `orgErrorAt` / `orgErrorAttempts` and the step renders
     "Checked N times, most recently at …".
   - **The busy state is `aria-busy`, never `disabled`** (F3, the
     `restore-built-ins.tsx` house rule). Re-entrancy is dropped by an in-flight
     ref inside the hook, so the control keeps focus while it works and N
     presses still cost one call.

   The step also renders `useXeroConnection`'s `error` now, so an OAuth callback
   that redirects back with `?error=` no longer lands silently. That value is
   **allow-listed on read** against `xero-oauth-callback-messages.ts` — the same
   three strings the callback route may write — because it is now rendered in a
   danger-styled box on two admin pages, and an unfiltered query parameter there
   is a phishing surface (React escapes it, so it was never XSS). Anything
   unrecognised becomes the generic "Xero connection failed" rather than being
   dropped.

Each step gates on **live server truth** (`isVerified(context)`); a small
`IntegrationWizardProgress` row persists only a resume cursor (advisory), so a
reload mid-flow resumes at the right step and a stale cursor can never skip a
gate. Advisory also means it loses to the operator: the shell tags its step
cursor with who placed it, and a resume that has not been APPLIED yet when the
operator clicks a step stands down instead of moving them (#2781, and see
`src/components/admin/integration-wizard/integration-wizard.tsx`). The window is
not the fetch — the shell renders a spinner until the cursor has arrived, so
there is no stepper to click while the GET is in flight. It is the React turn
after it resolves: the commit that first paints an interactive stepper, and the
passive effect that places the cursor, are two separate steps. Its length is
therefore main-thread scheduling rather than network latency, which is why it
fired under contended CI load and never locally.

**Cursor write order (#4014).** Cursor writes go out one at a time, all as
keepalive requests, and only the newest write that waited is sent next. Two
independent writes could reach the server in either order. The row keeps the
last one committed, so an older step could overwrite a newer one, and the
wizard then came back from OAuth on Credentials instead of Connect. A write
still waiting when the page is left, as it is for OAuth, goes out at once as a
keepalive request, so the newest position is not lost; the next page may still
read the cursor before that write commits.

**Mock-Xero E2E harness.** A test-only seam (`xero-mock-endpoint.ts`, gated on
`XERO_MOCK_API_ORIGIN`) routes the consent/token/connections/organisation calls
to gated `/api/testing/xero-mock/*` endpoints for the wizard happy-path
Playwright spec. It is **production-inert**: with the env var unset (every real
deployment) the OAuth/organisation code path is unchanged and the mock endpoints
404. C3 extends the harness with a webhook-validation ping and chart of accounts.

## Deep links into Xero (#2261)

The `xero-links.ts` builders cover two shapes of outbound link:

- **Object links** — a contact, invoice, or credit note, keyed on the Xero
  object's own id (`buildXeroContactUrl`, `buildXeroInvoiceUrl`,
  `buildXeroCreditNoteUrl`).
- **Organisation links** — the report centre (`buildXeroReportsUrl`) and the
  **"Go to Xero" button** in the Xero Sync page header (`buildXeroDashboardUrl`).
  There is one such button, in the page header rather than inside a section, so
  it is present whichever sections the admin has expanded.

Since #2283 the builders are the **only** way a Xero URL is spelled in `src/`:
the twenty-one inline `https://go.xero.com/…` strings that used to sit across
ten admin components (member detail and table, payments, subscriptions,
`sync-results-panel`, `shared.tsx`, `health-diagnostics-panel.tsx`) were all
migrated, so a change to `xero-links.ts` **does** reach every admin link into
Xero — though *reaching* a link is not the same as *scoping* it to the club's
organisation; see the bound below. The owner verified the failure mode those inline links carried: on a
Xero login with more than one organisation, a short-code-less URL lands in
whichever organisation the session last used — another club's books. Four of
them also used the new-app `/app/contacts/contact/…` path, which needs the
short code in the URL; they now go through `buildXeroContactUrl`, whose
`organisationlogin?shortcode=…&redirecturl=…` wrapper (short code known) or
session-scoped classic path (short code unavailable) is live either way. The
guard test `src/lib/__tests__/xero-links-guard.test.ts` fails CI on any new
`go.xero.com` URL literal in `src/` outside `xero-links.ts` — `https:`,
`http:` and protocol-relative `//` spellings alike, with prose mentions of the
bare host still legal and test files excluded (they assert and mock the
builders' exact output). It cannot see a host assembled from pieces, so it is
a brake on the obvious drift rather than a proof.

**The server-side rule (#2314).** Passing through a builder is not the same as
carrying the short code, and #2283 only reached the links a *client* component
renders. Everything built on the server was still short-code-less. The rule now,
settled by owner decision on 1 and 2 August 2026, is three sentences long:

1. **Every server-side producer resolves the short code**, by calling
   `getXeroOrgShortCode()` (`src/lib/xero-link-short-code.ts`) — the server-side
   twin of the `useXeroOrgShortCode` hook, wrapping
   `getXeroConnectedOrganisation`'s cache. It never throws and never hides a
   link; a null short code degrades to the generic URL. **Degrades, precisely:**
   a null short code means Xero is disconnected, mid-reconnect, or its
   organisation read failed — exactly when a stored URL is most likely to name
   books the club no longer owns — so `applyXeroOrgShortCode` **strips** the
   organisation in that case rather than passing the stored value through. A
   read can therefore never emit an organisation the club is not currently
   connected to, which is the half of the no-migration reasoning under rule 2
   that has to hold in the bad state as well as the good one.
2. **Nothing organisation-specific is ever persisted.**
   `XeroObjectLink.xeroObjectUrl` and `XeroSyncOperation.xeroObjectUrl`
   (`prisma/schema.prisma`) stay generic, because a short code baked into a row
   is wrong the moment the club reconnects to a **different** Xero organisation
   and nothing would ever correct it. `applyXeroOrgShortCode(url, { shortCode })`
   scopes a stored URL when it is read — and re-points one that already carries
   some other organisation's code, so a row written under a previous connection
   heals itself. This is an **invariant of the columns, not a convention**, and
   it is enforced in two places rather than promised. Most writes go through the
   two funnels in `xero-sync.ts` (`upsertXeroObjectLink` and
   `completeXeroSyncOperation`), each of which passes the value through
   `stripXeroOrgShortCode` on the way in — so none of the ~50 call sites that
   build a `xeroObjectUrl` and hand it to a funnel has to remember the rule.
   The link funnel's create-only insert (#5721) lives beside it in
   `xero-object-link-create-only.ts`, strips the same way, and is imported by
   `xero-sync.ts` alone, which the guard below pins.
   Three files cannot use a funnel and write the column with direct Prisma
   calls: `membership-cancellation-xero.ts` (a first-writer-wins
   `INSERT … ON CONFLICT DO NOTHING` claim, which an upsert would hand to the
   *last* writer), `xero-subscription-invoices.ts` (two link upserts inside a
   transaction whose shape the funnel's canonical de-duplication would change)
   and `xero-hardening-backfill.ts` (bulk `createMany` reconstruction of
   historical rows). Each strips at the write, and
   `src/lib/__tests__/xero-object-url-write-guard.test.ts` fails CI on any
   direct write of `xeroObjectUrl` that does not — including a fourth file
   appearing, or a payload moved out of the call where the guard cannot read it.
   A legacy row carrying a short code is normalised the next time it is written.
   No migration was needed or written: reads neutralise a stale code
   unconditionally (`applyXeroOrgShortCode` **strips** when no short code
   resolves, rather than passing the stored value through — see the note under
   rule 1 below), and writes converge.
3. **Emailed links are stamped at send time**, inside the three senders in
   `src/lib/email/admin-alerts-finance.ts` (manual-settlement conflict, repeated
   Xero failure, reconciliation report). A screen can re-render and pick up the
   current organisation; an email cannot, so it is the surface that most needs
   the organisation named, and the alert is a point-in-time snapshot of
   everything else it reports anyway. Those three senders are also the only
   callers that pass `getXeroOrgShortCode({ confirmLive: true })`: the 12-hour
   cache is per process and its invalidation bus reaches only the process that
   handled the connect/disconnect, so a cron or worker process can hold the
   PREVIOUS organisation's short code for hours after a reconnect — and
   `/organisationlogin/default.aspx?shortcode=…` actively switches the reader's
   Xero session, which makes a stale code worse than none. `confirmLive` forces
   the read and returns null unless it succeeded, so an email names the
   organisation only when it was confirmed at send time and otherwise degrades
   to the generic link. It is affordable because the senders bound it, not
   traffic: the repeated-failure alert and the settlement conflict are each
   throttled by a cross-instance `AlertCooldown` claim, and the nightly report
   takes one read for the whole email. The repeated-failure sender also reads
   the delivery policy and the opted-in audience first and makes no Xero read
   when either rules the alert out; with the claim held for a day in that
   case, a switched-off alert costs at most one policy read a day per failing
   key and no Xero read at all.

The producers behind the six server-fed render sites, all covered:

| Render site | URL produced by |
| --- | --- |
| `xero/_components/operations-panel.tsx` | `api/admin/xero/operations/route.ts` |
| `xero/_components/inbound-events-panel.tsx` | `api/admin/xero/inbound-events/route.ts` |
| `xero/_components/setup-panels.tsx` (duplicate contacts) | `xero-duplicate-contacts.ts` |
| `components/admin/xero-record-activity-panel.tsx` | `xero-record-activity.ts` |
| `components/admin/xero-suggested-contact-card.tsx` | `api/admin/xero/import-member-contact/route.ts` |
| `finance/_components/finance-dashboard-client.tsx` ("Open Xero reports") | `finance-dashboard-page/xero-reports-source-note.ts` (spread into the P&L and balance-sheet views' source notes) |

Three write routes also return a link in their JSON response — member
`xero-link`, member `xero-push`, and Xero `force-sync` — and those returned
links are scoped, so the admin who has just linked, pushed or force-synced lands
in the club's books. `import-member-contact` is where both halves of rule 2 meet
in one handler: it stores the generic URL on the `XeroObjectLink` row and returns
the scoped one.

`xero-duplicate-contacts.ts` was the in-tree contradiction that made this a
decision rather than a patch — one function passed a short code and another did
not. Both now resolve it the same way, and the private `getOrganisations` call
the first one made has been dropped in favour of the shared cache.

The whole rule is pinned by `src/lib/__tests__/xero-server-deep-links.test.ts`
(each producer, against the real builders),
`src/lib/email/__tests__/xero-alert-deep-links.test.ts` (send-time stamping),
`src/lib/__tests__/xero-object-url-write-guard.test.ts` (rule 2's write side, as
a mechanism) and the `applyXeroOrgShortCode` cases in
`src/lib/__tests__/xero-links.test.ts`.

The identifier a Xero URL needs is the organisation **short code** (`!aBc12`),
*not* the tenant GUID stored on the `XeroConnection` row. The GUID is not usable in a
Xero URL at all, so a link built from it would 404 — the reason every builder
takes an optional `shortCode` and degrades to a session-scoped `go.xero.com`
path without it. Both forms are live URLs; the short code only decides whether
the admin lands in **this club's** organisation or in whichever organisation
their Xero session last used.

The short code is read only from Xero's `getOrganisations` response, so it is
surfaced on **`/api/admin/xero/organisation`** (alongside the org name and
financial-year-end month), behind `getXeroConnectedOrganisation`'s 12-hour
in-process cache. It is deliberately **not** on `/api/admin/xero/status`:
status is a pure connection-row read that every admin surface gating on Xero
hits (`useXeroStatus`), and hanging a live Xero call off it would spend API
budget on pages that only ask "is Xero connected?". Client-side, the pages that
render Xero deep links — the Xero Sync page, the members list and member
detail pages, payments, and subscriptions — each mount
`useXeroOrgShortCode` (in `src/hooks`, shared since #2283) **once per page**,
only when connected, and pass the short code down to their link-rendering
components as a required prop; a null short code degrades every link to the
generic session-scoped URL, it never hides one. They join the setup wizard's
org confirmation and the subscription-lockout settings panel as callers of the
organisation route, and all of them share the one in-process cache, so a cold
cache still costs at most one `getOrganisations` call per server process per
12 hours. The finance dashboard used to make the opposite trade — link generic
rather than fetch a short code — on the reasoning that a live Xero call per page
load was too expensive. The shared cache is what retired that argument, so its
two "Open Xero reports" source notes (rendered by `finance-dashboard-page/pnl-view.ts`
and `finance-dashboard-page/balance-sheet-views.ts`, each spreading the one link
built in `finance-dashboard-page/xero-reports-source-note.ts`) now resolve the
short code server-side like every other
producer: one read per server process per TTL, shared with every other caller,
and a null one still degrades to the generic link.

Three honest bounds on that. First, the organisation route is **finance-only** —
settled, not open (owner decision, #2314, 2 August 2026): it asks for
`finance:view` in its own handler rather than leaving the area to be inferred
from the request path, so the answer no longer depends on a header
`src/proxy.ts` may or may not have stamped. Widening it to any admin who can
view settings was considered and declined — it grows the surface for no current
feature need. So "every admin" above reads "every admin holding the finance
area", which under the seeded role bundles includes the bookings, membership and
read-only administrators as well as the finance ones; an admin outside that set
(a content editor, say) sees the same links unqualified — degraded, never
hidden, which is the documented contract. `xero-organisation-route-authz.test.ts`
pins that audience against the real permission matrix.
Second, the short code arrives from a client fetch, so between mount and
resolution the links render their degraded `href`; a very fast first click gets
the session-scoped URL. That window is the pre-existing behaviour of the Xero
Sync page's button, now shared by four more pages.
Third, the 12-hour cache is per PROCESS and the invalidation bus
(`xero-organisation-cache-bus.ts`) reaches only the process that handled the
connect/disconnect. So after a reconnect to a **different** organisation, a web,
cron or worker process that did not handle it can keep serving the previous
organisation's short code until its entry expires. Accepted for screens — they
re-render, and re-reading per render is the cost the shared cache exists to
avoid; the alternative (stamping the summary with the connected tenant id and
re-reading that row to compare) would put a database round trip on every cache
hit, including the operations list an admin polls. Not accepted for email: see
`confirmLive` under rule 3. The bound is stated in full next to
`ORG_CACHE_TTL_MS` in `src/lib/xero-organisation.ts`.

`getXeroConnectedOrganisation` is single-flight and caches **failures** as well
as successes. A present-but-failing connection (revoked refresh token awaiting
re-entry, an org read 500, a per-minute 429 raised by a concurrent bulk sync)
would otherwise leave the cache permanently cold, so every admin page load would
re-attempt a live call — the state in which admins reload most. A failed read is
therefore cached for **60 seconds** (serving the last known summary, or nulls),
concurrent cold-cache callers await a single shared read, and this read passes
`maxRetries: 0` so it never waits out a 429 for minutes on a page-decoration
call. Any later success replaces the negative entry and restores the 12-hour
TTL.

Since #2394 the summary also carries **`readFailure`** — `disconnected`,
`rate_limited` (plus which Xero limit and any `Retry-After`) or `unavailable`,
null on success — because every other field degrades silently on failure, which
left callers unable to tell "Xero has no name for you" from "we never got to
ask". Classification is **name-keyed** (like `classifyXeroLockDateCheckFailure`
and `getXeroApiErrorInfo`) rather than `instanceof`: `XeroDailyLimitError` and
`XeroTransientOutageError` are raised by the process-global cooldowns *before*
any HTTP call, so they carry no status code and their own `retryAfterSec` is the
only "when will this clear" signal there is. A failure can arrive **alongside**
a real value, because the fallback still serves the last known summary — callers
should prefer the value and read `readFailure` as "this is why it is not
fresher". Existing callers that only want values (the deep-link short code, the
year-end month, the lockout panel) ignore the field and are unchanged.

`forceRefresh` skips the negative entry **and** the in-flight join, which is
what makes the setup wizard's **Try again** meaningful: within the 60-second
window an ordinary read would hand back the cached failure, and a retry that
re-serves the failure it was pressed to clear is worse than no button. Nothing
on this path auto-retries; a live read happens on a press, and once on the
return from Xero, where the organisation may have just changed.

It passes **`maxTransientRetries: 0, armTransientBreaker: false`** alongside
that, and the pair is one decision (#2394 review, F2). Exhausting the transient
budget arms `rememberXeroTransientOutage`, the **process-global** breaker that
fails every subsequent Xero call fast for two minutes — invoicing, sync and
webhook replay included. #2261 chose `maxTransientRetries: 1` so a single 5xx
could not trip it; #2394 then put an operator-facing button in front of this
read, rendered precisely when Xero is 5xx-ing and with copy inviting a press,
which turned that budget into "two Xero calls per press, and a press that can
stop invoicing". Zeroing the budget alone is *worse* (the first 5xx would arm
the breaker), so `withXeroRetry` gained an explicit `armTransientBreaker`
opt-out. The read still **respects** a cooldown armed by a call that matters —
it refuses before any HTTP and reports the remaining wait — it just may not
start one. A page decoration must never be able to stop invoicing, however
often a human presses.

Since #2423 the year-end read below takes the same pair for a different reason —
it is unattended member traffic rather than a button.

`getXeroFinancialYearEndMonth` (same module, feeding membership
financial-year resolution) is **single-flight but deliberately not
negative-cached**. The de-duplication is the half that is free: concurrent
callers on a cold or failing cache collapse to one underlying Xero call instead
of N, at the cost only that a joiner shares the leader's outcome rather than
making its own attempt. Negative caching is the half that is not free here —
this is a money-adjacent value, so a connection an admin has just fixed must be
picked up by the very next call, not up to a minute later. What it **does**
share with the summary read (#2283) is `maxRetries: 0` — a read that degrades
immediately and re-attempts shortly gains nothing by waiting out a 429 inside
the call — and, since #2423, the full `maxTransientRetries: 0,
armTransientBreaker: false` pair.

`maxTransientRetries` moved from 1 to 0 in #2423's review because the budget of
1 had exactly one stated job: exhausting it is what arms the breaker, so a
budget of 1 meant "two consecutive 5xx to arm". The opt-out deletes that job,
and what the second attempt still cost was a second live Xero call on every
failed read — during an outage, twice per throttle window against the
**per-tenant daily cap invoicing shares** — plus, when the 5xx carries
`Retry-After`, a sleep of up to `maxWaitSec` **inside the member request**, with
every concurrent caller joined to it by the single flight. Zeroing the budget is
only safe *alongside* the opt-out (otherwise the first 5xx would arm the
breaker), which is why the two move together here exactly as they do on the
summary read.

The arming opt-out is the same mechanism as the summary read's, reached from the
opposite direction. #2283 left the capability here on a **frequency** argument
("it takes two consecutive 5xx"), not on a finding that this read should be able
to stop the rest of the integration. That argument does not hold where the read
actually sits: it is on **unattended member-facing traffic** (the subscription
gate), so it fires with nobody choosing to trigger it, and failures cache
nothing — while Xero is 5xx-ing, only the attempt throttle below bounded it, and
at the 15 seconds it then had, one member request per window would have kept a
120-second cooldown permanently armed. Meanwhile the read's own failure costs nothing (it degrades
to the fallback month), where the breaker it armed turned queued invoicing into
FAILED-unattempted rows that nothing auto-recovers — sharply enough that a single
member `confirm-draft` request could arm the cooldown and then have its **own**
invoice refused by it. Detection is untouched: arming remains the default for
every call that matters — invoicing, sync, webhook replay and the lock-date read
— so a genuine Xero outage still trips the breaker, just never from here. And as
on the summary read, opting out of **arming** is not opting out of
**respecting**: a cooldown armed by one of those calls still refuses this read
before any HTTP, and it degrades exactly as any other failure does.

Be precise about what the opt-out costs, because arming was doing **two** jobs.
Detection is the one it keeps; the other was **storm control** — a read that
armed the breaker thereby suppressed *itself*, pre-HTTP, for the cooldown. Drop
arming and that suppression goes too, leaving the read free to make a live
`getOrganisations` call every throttle window for the whole of an outage. So
#2423's review restored it **locally** (see the throttle below): the read backs
off for about as long as the breaker would have held it, without touching any
other caller. That matters beyond quota tidiness, because the **daily-limit
gate is a separate mechanism this change does not touch**:
`rememberXeroDailyLimit` has no opt-out, is armed by any caller that sees
`x-rate-limit-problem: day`, and is enforced inside `getAuthenticatedXeroClient`
itself — so it stops **every** Xero call in the process for up to 24 hours,
which is far worse than the 120-second breaker. Bounding this read's
outage-time volume is what keeps a member page view from being a plausible
route to it.

Capping the retries removed something the waiting did as a side effect, so
#2283's review restored both halves explicitly:

- **An honest fallback.** A failing read returns the last successful year-end
  month if it has one, else the year-end month sitting on the connected-org
  **summary** cache — the same `getOrganisations` field, one cache along.
  Before, a cold cache plus one 429 returned `null`, and
  `getFinancialYearResolution` turns `null` into `DEFAULT_FINANCIAL_YEAR_END_MONTH`
  (March), silently moving the season boundary — and with it
  `isSubscriptionEnforcementActive` — for the requests that hit it. Both
  sources are cleared by the same invalidation and guarded by the same
  generation counter, so neither can resurrect a previous organisation's month.
- **Attempt throttling.** A failure records when the next live attempt is
  allowed, and until then non-forced callers are handed that same fallback
  without a live Xero call. This is attempt control, not a negative value cache
  (the owner's option A bans the latter): nothing is pinned, and `forceRefresh`
  ignores the window entirely. It matters because this read sits behind
  member-facing traffic, which is **serial** — single flight only collapses
  callers that overlap in time, so without a throttle a broken connection
  became one live `getOrganisations` per request, the fastest way to pin Xero's
  per-minute limit and push an instance towards the daily limit. (Before #2423
  it also armed the global breaker; it no longer can, which is why the window
  now has to carry the storm control on its own.)

  Two window lengths, one rule (#2423 review):

  - **15 seconds** by default. Deliberately a quarter of the summary read's
    negative TTL: this value is money-adjacent, so a connection an admin has
    just fixed comes back almost at once. It is what a `disconnected` failure
    gets — an admin reconnecting is the fix, and the next request must see it —
    and what **any** failure gets while the fallback is `null`, because a cold
    cache serves the March default until a real month arrives, moving the season
    boundary. The cold-cache exemption is capped at **eight consecutive
    failures** (~2 minutes): #2283's rule is about a blip, not a licence to poll
    Xero every 15 seconds for hours from a process that booted mid-outage, which
    is ~4 calls a minute against the same shared daily cap. After that the long
    window applies and recovery costs ≤2 minutes instead of ≤15 seconds — a
    process that has already spent two minutes serving the March default.
  - **~120 seconds** when the failure is `unavailable` or `rate_limited` (a
    5xx/408, a refused socket, a live 429, or either process-global cooldown
    refusing pre-HTTP) **and** a real month is already held. Nobody can fix that
    by acting now, the answer served meanwhile is the true one, and the length
    mirrors `XERO_TRANSIENT_FAILURE_COOLDOWN_SEC` — the suppression the breaker
    used to provide for free. It is duplicated rather than imported so that a
    test mocking `xero-api-client` wholesale cannot turn the window into `NaN`.

All three organisation reads in that module — the year-end month, the
connected-org summary, and `getXeroLockDates` — share **one generation
counter**, because they share one invalidation. A read that started before a
connect/disconnect must not write the old organisation's answer into the
freshly cleared cache. Be precise about what that guarantees: it bounds the
**cache**, not the value already in flight. The abandoned read still resolves to
the single caller that started it, and for the year-end month that caller may be
`refreshFinancialYearConfig`, which passes what it was handed to
`setFinancialYearEndMonth` — a module global in `financial-year.ts` with no TTL
and no generation, held until the next refresh. That residual is single-request
and pre-existing; the counter's job is to stop a stale answer being **repeated**
for a whole TTL.

**Do not read that module global to decide anything (#3116, #5604).**
`financial-year.ts`'s cached year-end is written only by
`refreshFinancialYearConfig`, and a process that has not called it yet holds the
March default whatever the club has configured. Background paths that need the
month (the membership sweep, the invoice and credit-note writers, the inbound
Xero handlers, the payment and settlement crons) now call
`refreshFinancialYearConfig()` once per run and pass the month on, and since
#5604 lint and a census ban reading the cache outside the admin layout's
bounded-wait fallback. Two places once got that wrong and both are fixed:
the membership sweep, which used it to decide **which season a Xero invoice
falls in** (and to bound the invoice query it sends), and four invoice and
credit-note descriptions, which used it to **name** the season. The sweep's
year-end is now a required field on `SubscriptionInvoiceMatchOptions`, resolved
once per run by `buildSubscriptionInvoiceMatchOptions` so a single sweep cannot
classify two invoices against two different windows; the description sites
resolve it and pass it explicitly. A caller that holds the value passes it; a
caller that does not resolves it — neither reads the global.

The lock-dates read is where that matters most. It is the fail-closed one: a
retroactive booking whose check-in falls on or before the effective lock date is
rejected at create time, and the read throws rather than degrading so the guard
can never be silently skipped. Without the generation check, a read in flight
across a reconnect would repopulate the just-cleared 5-minute cache with the
**previous** organisation's lock dates, and a booking that should have been
rejected would pass the guard and post its invoice into a locked period in the
organisation now connected.

**This read fires on mount of `/admin/xero`** (and, since #2283, of the other
deep-linking admin pages via the same hook), and that is a deliberate,
accepted exception to the usual reflex that live Xero calls hang off a click.
The click-only rule written on `/api/admin/xero/status` is scoped to the
**`?probe=1` connection-health probe** (#2105) and is untouched — a probe is an
uncached live call, so it must stay behind the "Check connection" button. The
organisation read is a different shape: it is cached in-process, so mounts do
not multiply calls. An uncached read is the only one that reaches Xero, and the
cache bounds that to **at most one `getOrganisations` call per server process
per 12 hours** — or per **60 seconds** while the read is failing, via the
negative cache below. A cold cache is also the only case that could stall the
link, and it degrades to the generic `go.xero.com` URL rather than blocking the
page. That was judged an acceptable price for links that always point at the
right organisation; hanging the read off a click instead would mean the
admin's first click went to the wrong organisation. `useXeroOrgShortCode`'s doc
comment carries the same note for anyone who arrives from the client side.

Cache invalidation is unchanged by the added field: the summary cache entry
holds the whole object, and `resetXeroOrganisationCaches` (fired from the
token store's connect/disconnect via `xero-organisation-cache-bus`) nulls it
wholesale — negative entries included, and abandoning any read in flight — so a
reconnect to a different organisation can never keep pointing "Go to Xero" at
the old org.

## Refactor opportunities (ranked)

Ranked by risk-reduction value; item 1 touches the most money-path logic.
These are candidates for future issues, not commitments.

1. **Split `xero-inbound-reconciliation.ts` (3,427 lines).** _Done (#1208 item 1
   / #1270):_ the file was split verbatim (behavior preserving, export-parity)
   into cohesive `src/lib/xero-inbound/<concern>.ts` sub-modules with an acyclic
   import graph — `types` (all interfaces + `XeroInboundReplayError`) and
   `constants` are leaves, as is `settled-allocation-change` (what officers are told
   of a change to settled credit, `INV-PAY-194`); the shared helpers `amounts` (money/credit/allocation
   math + metadata guards, including the still-local `getJsonRecord`),
   `object-links` (link dedupe/derive/find/recover) and `audit` sit above them;
   the per-concern reconcilers `contact`, `payment`, `invoice-paid-effects`
   (the internet-banking settlement flip + group-settlement side effects),
   `invoice`, `credit-note-repairs` (the two big business-state repairs
   `repairRefundedPaymentBusinessState` ~260 lines and
   `repairAccountCreditAllocationBusinessState` ~220 lines; what a note pays for,
   per payment, is `note-targets-by-payment`), `credit-note`, and
   the `incremental-reconciliation` cursor drivers depend only downward
   (`invoice` → `payment`/`contact`/`invoice-paid-effects`; `credit-note` →
   `credit-note-repairs`); and the `event-processing` worker (claim, dedupe,
   backoff, replay + the stored-event dispatcher and the public cycle/replay
   entry points) sits on top. `xero-inbound-reconciliation.ts` remains the entry
   as a re-export barrel over the unchanged public surface (3 functions +
   5 result types + `XeroInboundReplayError`) so every importer and the
   `xero-inbound-reconciliation.test.ts` doubles resolve unchanged. The
   settlement/repair code — the highest-risk money logic in the subsystem — now
   lives in `invoice-paid-effects` and `credit-note-repairs` where it can be
   reviewed in isolation.
2. **Split `xero-booking-repair.ts` (3,004 lines).** _Done (#1208 item 2):_
   the ~2,700 lines of private helpers were extracted verbatim (behavior
   preserving) into cohesive `xero-booking-repair-<phase>.ts` sub-modules —
   `-types`, `-deps`, `-utils`, `-payments`, `-object-resolution`, `-analysis`,
   `-findings`, `-classify`, `-load`, `-passes` — with an acyclic import graph
   (types/deps/utils are leaves; `classify` depends downward; the entry sits on
   top). `xero-booking-repair.ts` remains the entry (the `runBookingXeroRepair`
   orchestrator plus `formatBookingXeroRepairHumanSummary`) and re-exports the
   unchanged public surface. `classifyBookingContext` is a single sequential
   function that mutates its own local accumulators, so it stays whole in
   `-classify` (kept together, above the LOC soft cap, rather than editing the
   body). The private helpers still duplicate utilities elsewhere (JSON readers
   vs. `asRecord` copies in 4+ xero modules; `dollarsToCents` vs. shared money
   utils); de-duplicating them is deferred to item 6 to keep this split
   behavior-preserving.
3. **Make the outbox queue type first-class.** The PENDING query is a
   hand-written 12-branch `OR` over the `requestPayload.queueType` JSON path
   (unindexable), the dispatcher is a 12-way switch, and the 12 `enqueue*`
   functions repeat the same insert shape. A registry map
   (`queueType → {expectedOperation, handler}`) plus deriving the filter from
   the payload module's constant list removes three copies of the same
   knowledge. **Done (#1271):** `queueType` is now a denormalized, indexed
   `XeroSyncOperation` column (`@@index([queueType, status, createdAt])`),
   captured once at enqueue in `startXeroSyncOperation` (and backfilled from
   `requestPayload->>'queueType'`) and never updated afterward. The PENDING
   scan and (since #5228) the claim read the column; the `OR` is gone.
   **Why the column, not the payload, is the discriminator:** once a row is
   dispatched some handlers (the booking invoice, the refund and change credit
   notes, the joining fee and group invoices) overwrite `requestPayload` with
   their execution request and drop `queueType`, so the column and payload
   diverge post-dispatch. That divergence IS observed on PENDING: a pre-HTTP
   cooldown give-back (#2423) or an officer's Retry puts a dispatched row back.
   Until #5228 the outbox built its claim from the payload, so such a row was
   claimed as an invoice for a member, never matched, and skipped on every pass
   with nothing sent or alerted. The outbox now claims from the column and
   reads the payload only as a queued request for that column, and every
   PENDING writer leaves one (see "What a PENDING outbox row holds", above).
4. **Unify the operation-replay stack.** `xero-operation-outbox`,
   `xero-operation-outbox-payload`, `xero-operation-queue`, and
   `xero-operation-retry` describe one lifecycle (enqueue → scan/dispatch →
   execute → retry/replay → payload). _Done (#1272), in two owner-reviewed
   parts:_
   - _Part 1:_ the PENDING outbox scan
     (`processQueuedXeroOutboxOperations`) now filters on the indexed
     `queueType` column (using the `(queueType, status, createdAt)` index)
     instead of a hand-written 12-branch `requestPayload->>'queueType'` OR
     predicate, and the 12 queue-type values are consolidated into one exported
     `XERO_OUTBOX_QUEUE_TYPES` list in `xero-operation-outbox-payload` that the
     scan's `IN` consumes (single source of truth; per-type dispatch routing and
     the payload parse switch are byte-identical).
   - _Part 2:_ the duplicated claim-to-RUNNING `updateMany` in the outbox scan
     and the retry scan is extracted verbatim into one shared
     `claimXeroSyncOperationToRunning(id, guard)` primitive
     (`xero-operation-claim`); both callers delegate, passing only their
     guard predicate, so each resulting `WHERE` (and the atomic `count === 1`
     single-flight) is identical to before. A dispatch-domain test now drives the
     real if/else chain to prove it routes exactly `XERO_OUTBOX_QUEUE_TYPES`.

   _Deliberately not pursued (owner decision):_ physically co-locating the four
   files behind one `xero-operation-replay` boundary and folding
   `xero-stale-operations` plus complete/fail/requeue/stale into a single
   lifecycle god-helper — the column scan (part 1) and the shared claim helper
   (part 2) are the consolidations that de-duplicate real logic and close #1272;
   the rest would be churn without a behavioral payoff.
5. **Split `xero-hardening.ts` (1,606 lines).** _Done (#1208 item 5):_ the
   private helpers were extracted verbatim (behavior preserving) into cohesive
   `xero-hardening-<concern>.ts` sub-modules with an acyclic import graph —
   `-types` (all public type contracts plus the two shared private
   record types) and `-shared` (the failure-window/scope-key helpers and the
   REQUEUE/threshold constants used by more than one concern) are leaves;
   `-canonical-links` (`cleanupStaleCanonicalXeroObjectLinks`),
   `-repeated-failure` (`maybeNotifyXeroRepeatedFailure`), `-report`
   (`buildXeroReconciliationReport` + `sendXeroReconciliationReport`, including
   the #1196 persistently-failing inbound-events section), and `-backfill`
   (`backfillHistoricalXeroObjectLinks`) each depend only on the two leaves.
   `xero-hardening.ts` remains the entry and re-exports the unchanged public
   surface (5 functions + 9 types) so `xero-cron-runner`, the admin
   link-maintenance route, `xero-sync`, and the tests resolve unchanged.
   `-report` stays above the LOC soft cap (~960 lines) because it is
   irreducible under this split's own rules: `buildXeroReconciliationReport` is
   a single ~610-line function that must stay whole (carving it would break
   behavior preservation), and its remaining report-only helpers
   (`groupRepeatedFailures`, the issue-item/URL builders, the age/cutoff
   helpers) and report-only `Pick` types are consumed nowhere else, so moving
   them out would force exporting private helpers rather than keeping them
   module-internal.
6. **De-duplicate micro-helpers.** _Partly done (#1208):_ the byte-identical
   `asRecord`/`readString`/`readNumber` guards that appeared in `xero-sync`,
   `xero-operation-queue`, `xero-operation-retry`, `xero-admin-failures`, and
   `xero-operation-outbox-payload` now import from the shared `xero-json`
   module. The differently-shaped `getJsonRecord` guards from
   `xero-inbound-reconciliation` now live (still local, NOT merged into
   `xero-json`) in its `xero-inbound/amounts` sub-module after the item-1 split
   (#1270); merging them into `xero-json` is intentionally deferred to preserve
   behavior. The
   `readJsonRecord`/`readJsonString`/`readJsonNumber` guards from
   `xero-booking-repair` now live (still local, NOT merged into `xero-json`) in
   its `xero-booking-repair-utils` sub-module after the item-2 split; merging
   them into `xero-json` is intentionally deferred to preserve behavior.
7. **Finish retiring the `xero.ts` facade inside the subsystem.** _Done
   (#1208):_ no `src/lib/xero-*` module imports the `@/lib/xero` facade anymore
   — each imports the source domain module directly, and an `eslint.config.mjs`
   `no-restricted-imports` override forbids the facade path from `xero-*` files
   to hold the boundary. #4930 finished the job: every external caller moved
   to the focused modules, the facade was deleted, and the module-graph census
   replaced that override.
8. **Minor:** _Partly done (#1208):_ the `messageForTask` nested-ternary chain
   in `xero-cron-runner` is now a `switch`. The webhook route's per-category
   `if` blocks were kept — they emit real observability log lines, so dropping
   them would change log output rather than being no-ops.

## Credit lots and the outside-spend marker (#4219, expand release)

A credit lot's remaining balance is its amount less the slices drawn from it
(`MemberCreditNoteAllocation`) and less credit written down because its Xero note
was spent outside the app. A written-down lot is recorded as a negative
`ADMIN_ADJUSTMENT` row for the member stamped with the note, and the row that
releases the booking's applied credit is a positive `BOOKING_APPLIED` row. Both
carry `MemberCredit.outsideSpendConvergedAt`, which says the row is **not a
spendable lot**: a positive row is otherwise the member's own money, and the
planner would mint a Xero note for it. `src/lib/xero-credit-note-write-down.ts` is
the one definition; `gatherAppliedCreditLots`, the funding-lot finder and the
slice-fit check read through it, and `xero-applied-credit-slice-lookup.ts` holds
the two lookups they share. A note's write-down is taken once, from its oldest lot
first, not from every lot stamped with the note; the inbound repair never rewrites a
marked row's description.

This is the **expand release**: the readers ship first and nothing writes the
marker yet, so every row is unmarked and behaviour is unchanged. The writer, the
credit-note convergence, is a later release that must not be deployed until this
one is live and the previous app version has drained, so a previous version never
meets a marked row it cannot read.

## A credit note spent outside the app (#4218, #4219)

A treasurer can use a member's credit note in Xero directly (an offset, a payment
made against it, a manual allocation) without the app being told. For this one
fact, a credit note's remaining balance, **Xero's figure takes precedence over the
local ledger** (owner decision, 17 Oct 2026); everything else in the credit ledger
keeps the local ledger as its source of truth.

- **Signal.** The allocation worker asks Xero to allocate the note; Xero refuses it
  as larger than the note's remaining credit; a read of the note then confirms the
  refusal (the note shows less than the slice, and this invoice holds no
  allocation of the app's own that explains it). That is
  `CREDIT_NOTE_SPENT_OUTSIDE_APP` (owner decision, 19 Oct 2026: Xero's refusal,
  confirmed by a read, is the trigger, never a read made beforehand, which can lag
  an edit). A refusal the read cannot confirm is never acted on.
- **What counts as outside.** Decided from Xero's own list of what was done to the
  note, in that same read, never inferred from the app's ledger. An allocation to
  an invoice the app has a record of (a `XeroObjectLink` or a payment's
  `xeroInvoiceId`) or a payment the app made is the app's own, and the inbound sync
  mirrors it. Only an allocation to an invoice, and a payment, that the app has no
  record of is an outside spend. The routine writes down the lesser of the slice
  and the outside spend not yet written down for the note.
- **Converge** (`convergeCreditNoteSpentOutsideApp`, called by the worker, which
  then plans again so the booking's other slices still allocate). In one
  transaction, global lock then the member's credit-ledger lock, all state
  re-read under them:
  - a negative `ADMIN_ADJUSTMENT` row stamped with the note's id writes the lot
    down, and a positive `BOOKING_APPLIED` row releases the booking's applied
    credit by the same amount. The member's balance does not move. Both carry
    `MemberCredit.outsideSpendConvergedAt`: the marker says the row is **not a
    spendable lot** (a positive row is otherwise the member's own money, and the
    planner would mint a Xero note for it). `gatherAppliedCreditLots`, the
    funding-lot finder and the slice-fit check all read through
    `xero-credit-note-write-down.ts`, which defines the rows;
  - the booking's slice for that lot shrinks, or is deleted, so every reader that
    totals a booking's allocations sees only what Xero holds. When nothing is left
    to allocate the booking's unstamped rows are stamped with the note, as the
    engine stamps them after allocating, so the release does not net a later
    application to the booking;
  - `Payment.creditAppliedCents` is re-derived and the booking-ledger credits
    synced; the slice's failed allocation rows are closed through the resolution
    fields (reason `CREDIT_SPENT_OUTSIDE_APP`, no member id) and marked
    non-replayable; one `xero`-category audit row names the member as its subject,
    not its actor.
- **No Xero write, no money moves.** The member owes the released amount on the
  booking's invoice, which Xero's receivable already shows. The app's own booking
  page does not show a balance for a booking whose payment succeeded, so until the
  email lands the treasurer collects it from Xero. An automatic pay-link
  email to collect it is decided (owner, 17 Oct 2026) and ships as its own change
  after this one (#4253), settling the booking's existing open invoice.
- **Fails closed.** A cancelled booking, an owner who changed, no single slice for
  the note, a slice Xero already holds, a note shared by several lots, or an
  outside spend larger than the lot: nothing is written and the original failure
  stands. An unfinished deallocation of the booking's applied credit makes the
  worker wait (the existing busy path).
- **The evidence is read once, before the locks.** Xero's list and the note's total
  and remaining credit must agree (the list accounts for exactly what the note has
  lost, ignoring entries Xero marks deleted), or nothing is written. If the spend is
  reversed in the instant between that read and the transaction, credit Xero gave
  back is written down; it is capped by the booking's slice and is the inbound
  mirror's to restore.
- **Idempotent.** The write-down counts in the next calculation, so a repeat finds
  nothing missing; a concurrent run that lost the race finds the booking already
  converged, or its slice already shrunk below what was refused, and plans again.
- **Reversed or unnoticed spends** are the inbound mirror's, below: it restores a
  lot Xero gave back and writes down a spend that no booking tried to use.

## The inbound credit-note mirror (#4270)

The converge acts when Xero **refuses** an allocation the app tried. The mirror acts
on what Xero **shows**, so credit that no booking has claimed yet is not offered to a
member after it is gone, and credit Xero gives back is not lost. It writes only the
credit ledger, never Xero, and sends the member no email (owner decisions, 17 and 24
Oct 2026).

- **Where it runs.** Last in `reconcileXeroCreditNote` (the webhook path, reusing the
  note that handler already read, after the links and repairs it writes), and in a
  backstop sweep, the `credit-note-mirror` Xero cron task, run in the inbound
  reconcile's 15-minute slot. The webhook hook never fails the event: an error is
  logged and the sweep tries again.
- **One comparator.** `xero-credit-note-outside-spend.ts` holds the evidence parsers
  (`xeroAllocationsOf`, `xeroPaymentsOf`), the explained-shortfall rail
  (`spendIsExplained`: the list must equal the note's total less its remaining
  credit) and `outsideSpendCents`, and the gates a reading must pass before it is
  judged (`judgeOutsideSpendEvidence`: active, explained, settled). The converge, the
  mirror and the early warning (next section) share it, so they cannot disagree about
  what counts as outside.
- **Target state, not a delta.** With `O` the outside spend, `W` the net written down
  for the note (write-downs less restores), `D = min(O, lot)` and `delta = D - W`
  (`xero-credit-note-mirror-plan.ts`): a positive delta writes down at most the
  **free** part of the lot (not drawn by a booking's slice, not already written down,
  and not more than the member's balance, so it never goes below zero); a negative
  delta restores `-delta`, and never more than `W`. Credit already planned onto a
  booking is left to the converge, which also releases the booking, and the mirror's
  audit row records it as `leftForAllocationCents`. A replayed or out-of-order event
  cannot drift the ledger because the target is recomputed from Xero's list each time.
- **Rows.** A negative `ADMIN_ADJUSTMENT` row (write-down) or a positive one
  (restore), stamped with the note and marked `outsideSpendConvergedAt` like the
  converge's rows, so no reader treats either as a lot. `writtenDownCentsByCreditNote`
  returns the signed net, never below zero. One `xero`-category audit row per change
  (`xero.credit_note.outside_spend_mirrored`, `xero.credit_note.outside_spend_restored`),
  subject the member, no actor, committed in the same transaction; a no-op writes
  none. A restore's row names the bookings the converge released for the note, since
  the restore gives back the lot and not those bookings' applied credit.
- **One lot, one member, an active note.** The member is chosen before the transaction
  from the note's funding lot. A note that funds no lot is ignored (most events); one
  that funds several fails closed. A voided or deleted note is a different class of
  change: nothing is written and an error is logged for an officer.
- **Settled evidence.** The note's `UpdatedDateUTC` must be at least two minutes old,
  so an allocation or refund payment the app made and has not finished recording is
  not read as someone else's. A fresher note leaves a `RECHECK:<note>` row in
  `XeroSyncCursor`, which the sweep takes first on its next run. A missing or
  unreadable change time defers too. Credit drawn onto a booking whose allocation or
  deallocation is in flight (`PENDING` or `RUNNING`, or any deallocation fence) defers.
- **Locks.** The member's credit-ledger key only, never the global one: the mirror
  releases no booking's credit and moves no settlement money. See
  [CONCURRENCY_AND_LOCKING.md](../CONCURRENCY_AND_LOCKING.md#a-credit-note-spent-or-un-spent-in-xero-the-members-credit-ledger-only-4270).
- **The sweep** reads the population from the local ledger, never a Xero "modified
  since" cursor: notes funding a lot with credit not yet drawn or written down, or
  with a net write-down that could be restored. It reads at most 100 notes a run from
  a stored cursor (`SWEEP` row), stops after three failed reads in a row, and once a
  complete pass has run it does not start another for twelve hours (deferred rechecks
  are never throttled). Every read passes `armTransientBreaker: false` and respects a
  breaker armed elsewhere.
- **Kill switch.** A `XeroSyncCursor` row, `resourceType` `CREDIT_NOTE_OUTSIDE_SPEND_MIRROR`,
  `scope` `WRITES`, read live, so it takes effect on the next note with no deploy and
  no restart. While it exists (unless its metadata says `writesDisabled: false`) the
  mirror computes and logs what it would have written and writes nothing. Unset means
  writes are on.

  ```sql
  -- Switch the mirror's writes OFF.
  INSERT INTO "XeroSyncCursor" (id, "resourceType", scope, metadata, "createdAt", "updatedAt")
  VALUES (gen_random_uuid()::text, 'CREDIT_NOTE_OUTSIDE_SPEND_MIRROR', 'WRITES', '{"writesDisabled": true}', now(), now())
  ON CONFLICT ("resourceType", scope) DO UPDATE SET metadata = '{"writesDisabled": true}', "updatedAt" = now();

  -- Switch them back ON.
  DELETE FROM "XeroSyncCursor" WHERE "resourceType" = 'CREDIT_NOTE_OUTSIDE_SPEND_MIRROR' AND scope = 'WRITES';
  ```
- **Differences from the converge.** The converge refuses a spend larger than the lot
  (`unexplained-spend`); the mirror bounds it by the lot, since it works from the
  whole list. They agree on everything up to that point, in either order, and
  together write down exactly `D`.
- **Deploy order.** No migration. A version before #4251 (the converge and the net
  readers) reads a written-down lot as free again. Deploy after #4251 is live and its
  predecessor has drained or, if the two ship together, switch the writes off before
  the deploy and back on once the previous colour has stopped (UPGRADING).
- **Rollback.** Switch writes off and correct the note's evidence in Xero; the mirror
  restores the credit. Never offset a wrong write-down with a manual credit
  adjustment: it is a spendable credit with no note, so a fresh Xero note would be
  raised for it while the original still holds the credit.

## Early warning: a booking's credit note spent outside the app (#4220)

The mirror leaves credit already drawn onto a booking to the converge, which acts only
when Xero refuses that booking's allocation. Before then, an officer is warned (owner
decision, 24 Oct 2026): a finding in the booking repair check and a count on the Xero
Health Snapshot. It is **read-only and derived on every ask**: no ledger row, no Xero
write, no stored flag, no audit row, no email, and no Xero call.

- **Evidence, kept at ingest.** `reconcileXeroCreditNote` already holds the whole note.
  When the note funds a credit lot it merges one key, `spendEvidence`, onto the note's
  non-refund-note links: status, total, remaining credit, the allocation and payment
  lists in exact cents, Xero's change time and when it was read
  (`xero-credit-note-spend-evidence.ts`). It goes through the link funnel's top-level
  merge, so the key is replaced whole and the outbound keys beside it are kept. The
  reading, not a verdict, is stored, because whether a spend is the app's own depends
  on local links that can land later. A failure to build it is logged and never fails
  the event. Refund notes never carry it.
- **The check** (`findCreditNotesSpentOutsideApp`, `xero-credit-note-spent-outside-flag.ts`).
  The candidates are every funding lot whose note has a stored reading, so a booking
  is warned about before the allocation engine's first attempt. Slices exist only once
  the engine has run, and a card booking allocates only at invoice or capture. A note
  is flagged only when all of these hold:
  - it funds exactly one lot;
  - its newest stored reading passes the mirror's gates. Readings are ordered by
    Xero's change time, then by when they were read (`compareSpendReadings`). Ingest
    does not write a reading over a kept one of a later change;
  - the mirror's arithmetic, fed the outside spend from current local links, leaves
    `leftForAllocationCents > 0`;
  - Xero's remaining credit is less than what the app still has to allocate from the
    note. That is the lot's slices on this note with no active completion link
    (`slicesHeldInXero`), plus what the engine will draw from the lot for the member's
    applied credit no slice covers yet (`unallocatedAppliedCreditCentsByBooking` less
    each booking's slices). This comparison runs first, so a note Xero can still cover
    never reaches the outside-spend read, the balance or the mirror's arithmetic.

  The draw is the engine's own, replayed. The engine fills applied credit from the
  member's lots oldest first (`CREDIT_LOT_USE_ORDER`). Each lot gives its free credit:
  amount, less all slices, less its note's write-down. Both read the lots through one
  loader (`loadFreeCreditLots` in `xero-applied-credit-lots.ts`) and fill them with one
  function (`fillLotsInOrder`, which the planner wraps and which never throws on a
  shortfall). Credit an older lot will take never counts against this note, even when a
  debit that uses up no lot (an admin adjustment) has emptied the balance. The total
  that lands on a lot does not depend on which booking the engine allocates first, but
  which booking's credit lands there does. So every waiting booking with uncovered
  credit is named when any of it lands on the lot: the conservative choice.

  A missing, malformed, inactive, unexplained or unsettled reading flags nothing, so an
  outage or a half-written list raises no false alarm. Left out, so the flag clears
  once the work is dealt with: a booking whose applied-credit allocation an officer
  resolved in Xero (`getBlockingOperation`'s resolved answer, on the queued allocation
  or the slice's own attempt). The repair check reports that booking as
  `RESOLVED_IN_XERO_BY_OFFICER`, once, while the note is flagged for another booking.

  A cancelled booking counts while the engine still works for it. A cancel with
  nothing captured settles the booking's applied credit (`appliedCreditSettledByCancel`,
  #3836): its invoice is cleared by a note sized net of the slices already committed,
  so the engine plans nothing new for it, but still sends those slices. A cancel after
  capture settles nothing, and the engine plans as for a live booking. So a cancelled
  booking's unsent slices always count, and its uncovered credit counts unless the
  cancel settled it (`bookingsAppliedCreditSettledByCancel`, the same rule over many
  bookings). It is named like any other booking, because the converge refuses a
  cancelled booking and only an officer can act.

  The converge's own close (`isClosedByCreditSpentOutsideApp`, #4338) is not an
  officer's resolve. It leaves what is left of the slice to a fresh attempt, and its
  write-down is already in the ledger. So the slice is judged as any other, and the
  flag clears once the mirror's arithmetic finds the spend absorbed. It is never
  reported as resolved in Xero: the released credit is chased by card (#4253).
- **Where it shows.** The repair check reports
  `APPLIED_CREDIT_NOTE_CONSUMED_EXTERNALLY` (warning, no action, never auto-applied)
  on each waiting booking: one with a slice Xero does not hold, or with applied credit
  no slice covers yet. The Health Snapshot's **Credit used in Xero** tile counts the
  flagged notes; it shows **Unknown**, not **Clear**, when the server sends no count.
  The check reads the slices of lots whose note has a reading, and those members'
  lots once each for the draw; the balance is read once per member, and only past
  the cheap comparison.
- **Lag.** The reading is only as fresh as the note's last inbound event (webhook,
  cursor sync or sync-now), so a spend shows, and a reversal clears, after that
  event. A note with no event since this release has no reading and is not flagged.
  A note that funds a lot but has no active credit-note link never gets a reading,
  because the reading rides on that link, so it is never flagged (a stated limit).
  The converge, not the flag, protects an allocation.
- **Deploy.** No migration. The previous colour ignores the new key; the new reader
  treats an absent key as no reading. Rollback is a revert, and the stored keys stay
  inert.

## Card payment for credit released after an outside spend (#4253)

After a credit note is found spent outside the app (previous section), the booking's
applied credit shrinks and the booking owes the difference. The member is asked for it
once, by card, and Xero is told about the payment without a second invoice.

- **No new invoice.** The released amount already stands on the booking's own
  invoice (`Payment.xeroInvoiceId`). The request is written with
  `hadIssuedXeroInvoice: false`, so no supplementary invoice is raised for it.
- **Sizing reads Xero.** The amount is the smaller of the release, what the ledger
  shows owed and unasked, and the invoice's `AmountDue` from a live read. A paid
  invoice closes the request; an invoice that is not open (voided, draft, unreadable)
  retries and finally alerts, because the member does owe the money.
- **The payment is a sweep** (`credit-release-xero-payment.ts`). Each run re-derives
  from the booking's ask chain which captured card payments collected credit-release
  money (`planCreditReleasePayments`) and records that part with
  `createXeroPaymentForInvoice` against the booking's invoice, from the Stripe
  account, dated the day Stripe took it. The `XeroObjectLink` (role
  `CREDIT_RELEASE_PAYMENT`) is the done marker. An edit's own money stays on its
  supplementary invoice, so one card payment is recorded against two invoices. That
  holds in either order: a release on an unpaid edit request merges into one request
  (#4491, `INV-ADDPAY-052`) only where the edit's waiting invoice can move onto it
  (`anchorInvoicesMoveRefusal`, the one test the superseded-invoice move itself asks,
  read through `readAskInvoicesForCarry`), so its capture releases that invoice for the
  edit's own amount and the sweep records the rest. An edit billed on a #3980 gap
  invoice anchored on it is not merged: the merged capture's receipt would record it
  on the booking's invoice.
- **One writer per capture.** The ordinary additional-capture receipt writer
  (`readCaptureRecorder`) stands down for a capture the sweep owns, and subtracts the
  sweep's share from one it shares with an edit, so the card payment is never recorded
  twice on the primary invoice. The #3980 gap invoice never pays itself from the
  sweep's share either (#4494): `readCapturedStripeCash` names each capture's
  `sweptCents` (all of a held one), and `attributeGapCash` takes them out first, so
  the gap is raised unpaid where only that money could pay it. A gap invoice queued
  before that fix, or by the previous colour, is caught both ways, on OVERLAP: what
  the gap takes of a capture plus the sweep's share (the larger of the ledger's and
  its `CREDIT_RELEASE_PAYMENT` links') exceeds the gross capture, or the sweep holds
  the capture. The sweep holds, with an alert, where an overlapping gap invoice's
  payment may be in Xero (`gapPaymentMayBeInXero`; `readRecordedByPrimaryOrGap`, the
  reader the receipt uses, which counts the invoice body a send stores before any
  Xero call), and waits, silently, for one that cannot have paid yet only while it
  can still send (`gapRowCanStillSend`: it can run again - live, or FAILED or PARTIAL
  and replayable, unresolved - within seven days of being queued, `GAP_SEND_WAIT_MS`); past that it
  holds and alerts daily, naming the row: retry it or wait, for a row that can still
  run (`isRerunnableOperation`, the in-memory twin of `rerunnableOperationWhere`);
  record the payment by hand, for one that cannot (`gapUnsentAlertDetail`). A PARTIAL repair skips a gap payload
  already set unpaid without asking again. The
  gap invoice's send, an officer's Retry and the PARTIAL repair record no payment on
  overlap and alert (`unpaidGapPayloadIfOverlapping`, `skipPartialGapRepairPayment`):
  the payload goes unpaid, naming no capture only where its payment provably never
  reached Xero, else still naming them so the sweep keeps holding. A gap invoice
  that takes only an edit's own part of a shared capture still pays.
- **It fails closed.** An invoice no longer open, owing less than the card took, a
  partly refunded capture, or a chain that cannot be traced records nothing and alerts
  the officers once a day; failed attempts are an hour apart and capped at five. A
  payment attempt that timed out or never finished is not sent again, because Xero
  forgets its key after about six minutes and a repeat could be a second payment
  (ALP-1198, ALP-1271, `INV-INT-058`). One still RUNNING is waited for in silence
  for 15 minutes (`isStaleRunningXeroOperation`; from its creation where it has no
  start time), as it may be a live send. Past that it is
  held with a daily alert: the officer checks the invoice, records the payment if
  it is missing, then uses Mark failed and Resolve. A queued row is held at once.
  For queued rows and rows without a start time, Mark failed is unavailable:
  ask the system administrator for help. One ended at its time limit, by a
  dropped connection or by a 5xx (ALP-1270), or marked failed after a stall, is
  held at once. Resolved attempts stay fenced against
  another send but no longer use a work slot or raise an alert. A refusal, or a
  connection that never opened, still follows the ordinary retry policy.
- **Xero first closes the request.** An unpaid request that carries nothing, or that
  carried only earlier credit-release requests (all of it stands on the booking's invoice),
  is closed when Xero shows its invoice paid (`credit-release-ask-close.ts`), the seam the
  inbound credit mirror can feed. One that carried an edit's money stays open for a person.
  The money is written as bank cash.
- **Switch.** Raising requests starts off. Set the `XeroSyncCursor` row
  `resourceType = CREDIT_RELEASE_ASK`, `scope = WRITER`, `metadata = {"enabled": true}`
  once the previous deploy colour has drained; set `enabled` to anything else to stop
  new requests (ones already raised still finish). Only releases created after the
  row was made are asked, and once it is enabled do not roll back to the previous
  colour: it would not know these requests.
- **Bank transfer.** The request email can offer a bank transfer beside the card
  (`credit-release-bank-transfer.ts`). The app holds no account details: the club writes
  them in the `paymentRequest.bankTransfer.instructions` booking message (Admin → Messages & email → Booking
  Messages) and the email quotes the booking's Xero invoice number as the reference. It is
  offered only when the request is all released credit and equals what Xero shows the
  invoice still owing as the email is built, so a transfer of it clears the invoice; with no
  details written, on a request an edit was merged into, or for any other amount, the email
  offers card only. Xero matching the transfer to the invoice shows it paid, which the closer
  above turns into a closed request, one that carried earlier released credit included. A
  transfer that leaves the invoice part-paid closes and resizes nothing: before each reminder
  the invoice is read again, and showing less owing than the request's released credit stops
  the automatic reminders and leaves one audit note for the officers (`INV-ADDPAY-049`,
  `INV-ADDPAY-051`).
- **Reminders and merged requests.** The member is emailed at once, then reminded every 7
  days, four reminders after the request, and the officers' queues chase after that
  (`INV-ADDPAY-048`). An edit
  made while a release request is unpaid merges into one request; the card payment is
  recorded against both invoices (the release's money by the sweep on the booking's
  invoice, the edit's own by its supplementary invoice), with no step in Xero.
- **Backlog.** Releases from before the writer switch are asked for in small batches by a
  second `XeroSyncCursor` row, `scope = BACKLOG`, `metadata = {"enabled": true, "perRun": 5}`
  (`perRun` optional, default 5, at most 25), which needs the writer on as well. Each batch
  writes one audit row, and each release is re-checked against the ledger and the invoice
  in Xero before anyone is asked, closing with an audit where nothing is owed
  (`INV-ADDPAY-050`). Set the bank details first, enable the writer once the previous
  colour has drained, then the backlog.
- **A refund of that card payment is credited on the same invoice** (#4493).
  Once the sweep has recorded the payment, a later refund of it — a price
  reduction, or a refund an officer makes — raises one credit note for the
  refunded amount against the booking's invoice, and sending the refund again
  does not raise a second. On a bank transfer that note is the refund's own
  (`queueWebhookCardRefundNotes`, `INV-ADDPAY-047`); on a card payment the
  existing per-delta note names the invoice the sweep recorded
  (`readCreditReleaseReceiptInvoiceId`). A capture that also has an
  additional-capture receipt keeps that receipt's invoice on the whole refund.
  A late capture on a cancelled booking keeps its own route, where the
  sweep's payment is its receipt (#4380, `readCreditReleasePaymentLinks`): the
  same one note, sized by the late-capture writer, for the cents its links
  record (a link with no figure counts for none).
- **The cut-over** (#4380). Every link the sweep writes from this release on
  carries `notesRefunds: true`. A late capture whose links are all older reads
  as resolved by hand (`sweptBeforeCutover`): its card refunds may already
  have been recorded by hand, so no note is raised for them, by the webhook,
  the follow-up or the nightly credit check, and the repair tool's
  `LATE_CAPTURE_CARD_REFUND_RECORD_BY_HAND` asks the treasurer to check them
  (the release's after-deploy step).
- **A late capture waits for the treasurer** (#4380). The sweep knows a late
  capture by its record, or, on a cancelled booking, by having landed after
  the cancel (`findCapturesLandedAfterCancellationOnBooking`), and asks the
  one late-capture decision (`readLateCaptureDecision`) first: while the
  approval task is open, or before the record exists, it waits; a refunded
  capture is never recorded (`refunded`). Once Xero owes the receipt - kept,
  or its approved refund closed paid another way (lane choice, 7 Dec 2026
  (the Recommended option)) - it is
  planned as it was captured (`readCreditReleaseLateCaptureReading`), so a
  close that marked it refunded is still recorded and its waiting bank note
  then follows. Where the cancel's clearing note took the booking invoice to
  nothing owed, it is not recorded there (`clearedAtCancel`): it is no change
  payment, so the keep gives it its own `KEPT_LATE_CAPTURE_INVOICE`
  (`keptChangeCaptureRoute`, `INV-PAY-110`), and the repair tool queues one
  that is missing. The recorder
  reads the same rule (`readCreditReleaseCaptureShareAsSwept`), so the two
  never both record it. After recording, the follow-up
  (`answerKeptLateCaptureRefunds`) notes refunds already taken, and each run
  asks it again of recorded late captures refunded since. A stand-down writes
  nothing, alerts no one and does not use up the run's limit. A late
  capture's 90-day window runs from its task's decision (or a later close on
  the payment), not from the request. Run counts are per request row, not per
  capture. Stated limit: a capture that landed after the cancel with neither
  its record nor the cancel's claim on its intent is not known as late; the
  sweep may record it, and its refund still gets its note.

Rules: `INV-ADDPAY-045`, `INV-ADDPAY-046`, `INV-ADDPAY-048`, `INV-ADDPAY-049`, `INV-ADDPAY-050`, `INV-ADDPAY-051`.

## Organiser-paid bank-transfer extras (#4299)

A change to a place paid through the group's combined invoice bills the
organiser, including its late-change fee. `organiser-billing.ts` resolves the
settlement, combined invoice and organiser; contact resolution runs outside the
edit transaction. Every edit door calls `queueOrganiserExtraForChange` after
creating its change history, inside its existing global money claim. The
supplementary invoice uses that change's existing anchor lock, so after-commit
kicks and historical repair find the same invoice. Its link records the payer,
combined invoice and signed price/fee figures. A missing combined-invoice record
refuses an increase only; disconnected Xero leaves an unpaid queued invoice. The
joiner is asked for nothing (`billedToOrganiserCents` tells the edit's emails
and response who was billed). The joiner's payment has no primary invoice: its
history is not marked as settling one, and the edit's Xero leg queues or records
no primary-invoice update for it.

`organiser-extra-state` and `organiser-extra-netting` reserve unpaid releases
before policy refunds. `ORGANISER_EXTRA_ADJUSTMENT` operations execute voids or
credit notes outside the money transaction. Only an invoice with no payment and
no credit (`classifyGroupSettlementInvoiceState`) is voided; any other receives
an allocated note for the unpaid portion. A still-queued invoice a waiver covers
whole is marked `SKIPPED` before it reaches Xero, status-guarded so a create
already running keeps it. Cash pays fees first; paid price refunds
follow policy, with notes split between extra and combined invoices. Refund
notes wait for their bank-transfer hand-back to complete and for the target
invoice to have nothing due; a delayed waiver keeps payout pending. A settled invoice's
note is settled through the existing refund-note settlement helper. The worker
re-reads invoice amounts after creating or recovering the waiver note, before
allocation, to recognise cash that raced the provider call and shrink the note.
The created note is written on the operation row before any allocation or
payout (`recordCreatedOrganiserNote`, #4655, `INV-INT-034`). A create can stall
in Xero past the stale threshold and be reset while its call still waits; the
organiser adjustment's Retry runs on that same row (handed back to PENDING in
place), and a run that finds a note there continues from it. So the note lands
where a success may (`INV-INT-029`) and no other note is recorded: the run's
own claim; a row a reset left FAILED, which the same write takes back RUNNING
under a fresh claim (#4672) that this run then allocates or pays out and
completes or fails under, the outbox following that claim, while Resolve and
Retry refuse the RUNNING row; or a row a Retry queued, where this run stops
(counted skipped) and the queued run finishes from the note, never raising a
second. A row resolved by hand, held
by a retry's claim, recording another note or closed takes nothing: the run
returns without failing it, and the note is warned, audited once
(`xero.organiser_adjustment_note.late_note_not_recorded`, `xero`) and sent
through #4374's **Xero Sync Error** alert once per note
(`xero-success-after-resolution:<operation id>:<note id>`), by the trace #4426's
refund note uses (`traceUnrecordedLateNote`). A resolved row is kept out by
choice: nothing retries it, so landing would only add an allocation or refund
payment after an officer took the adjustment over. Limits: a retry running when
the note returns may record that same note through Xero's idempotency key, so
the alert asks for a comparison before voiding; a process dying before the
audit row leaves the warning only.
A run that recorded its note on its own claim can still stall in a later Xero
call past the stale threshold, be reset, and have its row resolved or queued
again by an officer, or taken by a later claim (#4680, `INV-INT-034`). So
immediately before each money-moving call after the record - the waiver's
resize and allocation, the refund note's settlement and, inside it
(`beforePayment`), its refund payment, and a completion with nothing left to
allocate or a settlement that returned before its payment (Xero already shows
the note settled, perhaps by an officer's hand; #4703 review) - the run reads its row status-guarded on its claim
(`holdsXeroOperationClaim`: RUNNING under the claim's `startedAt`). A run that
lost it calls nothing, writes no outcome (the outbox counts it skipped) and
is traced (`traceOrganiserRunStoodDown`): a warning, one `xero` audit row
(`xero.organiser_adjustment_note.run_stood_down`), and, only on a row resolved
by hand, #4374's alert once per note; elsewhere the row still records the note
and its Retry, queued run or later claim finishes from it. The window narrows
to the one call in flight; it cannot close. A call that completes in Xero
after the claim is lost is a real success, so its completion lands as
`INV-INT-029` lands any success on a row no claim holds, alerted on a resolved
row, rather than being dropped.
Inbound extra receipts retain the original paid share and add actual cash once;
a reversal of cash already partly refunded records nothing and raises one
non-replayable review row in Xero Operations instead of failing the event. Once
receipts exist, refunds (the organiser's group cancel included) are recorded on
the payment's transaction rows, never on its mirror alone. No synthetic bank
payment is posted to Xero.

The app notice uses `group-organiser-extra-invoice`, is addressed and attributed
to the organiser's booking, and names the place, change, amount and invoice.
It is durably queued for the normal email retry worker (15-minute backoff), with
a change-stable identity, names only what is owed after reserved waivers, and is
not sent when nothing is. Suppression and recipient authority still run; the
joiner's private booking URL is never included. Xero does not email this invoice.
Historical B1 billing is an explicit reviewed repair action, described in
[Maintenance](../MAINTENANCE.md); its findings join the place's ordinary repair
findings rather than replacing them.

## A member's supplementary invoice number (#5528)

An Internet Banking edit that raises a booking with a linked primary invoice is
billed on a supplementary invoice the outbox raises after commit. The "Booking
Modified" email therefore names no invoice number: it says a separate invoice
will follow, with the booking's payment reference (`INV-PAY-170`). Once
`createXeroSupplementaryInvoice` has the invoice from Xero, it queues
`booking-change-invoice` to the booking's owner with the invoice number, amount
and reference, durably and keyed on the Xero invoice id, before the row
completes. It is not sent for an organiser's place (that is
`group-organiser-extra-invoice` above), an invoice that records a card payment,
or a change asked of a card (`changeCardAsksWhere`; a released-credit card
request is not a change's ask). An increase billed on a primary invoice that did
not exist yet is asked for by the edit instead: in "Booking Modified", or in
`booking-change-payment-request`, sent as promptly, when the member is not sent
that email (`INV-PAY-163`, `INV-LOCKOUT-073`). Xero does not email this invoice. While the
Xero module is off, the edit's email and the booking card make no "will follow"
promise (`isXeroInvoicingEnabled`). The edit still queues the invoice, and its
immediate outbox kick checks only that Xero is connected, so a club that is
still connected gets it raised and the member sent its number, with the note
that an early payer need not pay again.

## Unallocated overpayments and prepayments (#5204)

A member who pays more than they owe, or before any invoice exists, leaves the
money in Xero as a **receive overpayment** or **receive prepayment** on their
contact. Finance sees that money from inside the app, turns a document into
the linked member's credit ("Turning a document into credit" below), and the
app spends that credit on a booking's invoice and returns it ("Spending and
returning backed credit" below).

**The snapshot.** `refreshXeroCashCredits` (`src/lib/xero-cash-credits.ts`)
pages `getOverpayments` and `getPrepayments` with `Status=="AUTHORISED"`, 100 a
page, through `callXeroApi` with `armTransientBreaker: false`, and keeps only
the `RECEIVE-*` types. It reads **every page of both kinds before any write**.
A failed page, an answer with no list in it, more than 50 pages, or an open
receive document it cannot read (no id, contact or currency, an unreadable
amount) throws and changes nothing. A list read over several pages can skip a
document, because one used up on an earlier page mid-read shifts the rest up a
place; so when a kind took more than one page, every stored open document of
that kind the list did not return is read again by id (`getOverpayment` /
`getPrepayment`) before it may be zeroed; Xero's 404 for one counts as spent,
so a removed document cannot fail every later refresh. Only a
complete read reaches the write transaction, which upserts each listed document
and sets the remaining balance of every stored open document the read did not
list to zero. A zero is what Xero says of a document fully allocated or voided; the
row is kept because backed credit may come to name it.

**An older read never overwrites a newer one.** The read records when it began.
The write transaction first advances the `XeroSyncCursor` row
(`XERO_CASH_CREDITS` / `default`) only if its stamp is older than this read. That row
lock serialises overlapping refreshes (the nightly cron and an officer's
Refresh), and a read that began before the one already written writes nothing,
so it cannot re-create a document the newer read found spent. Each row write
repeats the condition on `XeroCashCredit.syncedAt`. Replaying the same read
writes nothing. No advisory-lock key is involved.

**The member** is matched when the queue is read: the member whose
`Member.xeroContactId` (unique) is the document's contact. It is not stored, so
linking or unlinking a contact shows at once. A contact no member is linked to
(an organisation, an unlinked person) shows as "No member linked".

**When it runs.** Daily at 02:50 club time, with its own Sentry monitor, as the Xero cron
task `cash-credits` (job `xero-cash-credit-refresh`, recorded in cron health,
skipped when Xero is not connected), and on demand from the queue page's
**Refresh from Xero** (`POST /api/admin/xero/cash-credits`: finance edit, three
a minute per officer). Each officer refresh writes an audit row
`XERO_CASH_CREDITS_REFRESH`, success or failure, before it answers; the write is
awaited but best effort (the route's own write, not the fire-and-forget
`logAudit`), so if it fails the failure is logged and the answer is unchanged. A refresh that was saved always answers as saved: if the
list cannot then be reloaded, the answer carries `queue: null` and the page asks
the officer to reload. A database fault once the snapshot transaction has begun
answers "We could not confirm whether the refresh from Xero was saved";
"Nothing was changed" is said only when Xero, or the stored list a multi-page
read checks, could not be read before anything was written (#5359). Reading the
queue (`GET`, finance view) makes no Xero call.

**The link into Xero** opens the document's contact. Xero documents no web
address for an overpayment or prepayment by its own id; an overpayment is shown
through its bank transaction, whose id the list does not return. The owner's
demo-company pass is where a direct address can be confirmed.

**Currency.** Each row records the document's own `currencyCode`, and the queue
marks a document not in the club's currency. Its cents are in that currency.

**Stated limits.** No live Xero call was made to build this: the paging, `where` filter and
field shapes rest on the vendored `xero-node` SDK and the in-repo Xero fake.

### Turning a document into credit (#5204)

`INV-PAY-173` is the rule. Each queue row with a linked member, in the club's
currency and with something left to convert, has **Convert to credit**
(finance edit). It asks for the two-person credit adjustment
(`POST /api/admin/members/[id]/credits` with `xeroCashCreditId` and no grant
account), checked against the last refresh. A different finance officer
approves it in Manual Credit Approvals or on the member's credit card, which
show it as "From a Xero overpayment (no credit note)".

**Approval reads Xero first.** `readConversionBeforeApproval`
(`xero-cash-credit-conversion.ts`) reads the document by id before the
transaction opens; a failed read refuses the approval and changes nothing. In
the transaction, after the member's credit-ledger key, the document's own
advisory key (`lockXeroCashCreditDocument`) serialises every approval of that
document, even for two members after a merge, and the cap is checked under it.
The cap is `conversionRoom` (`xero-cash-credit-backing.ts`), the one rule the
queue's Convert control and its flags read too: Xero's balance now, less the
credit already converted from the document that Xero still holds
(`backedCentsXeroHolds`: the free credit of every lot the document backs, plus
cents a booking holds that Xero has not yet allocated; an allocation recorded
after the read began counts as still in the balance), less earlier ordinary
grants that may be the same money (below). It is none while credit from the
document is on its way back after a cancel: the return deletes the allocation
in Xero before it records that, so for a moment Xero's balance includes cents
the app counts nowhere. The loader reads the document's slices before and
after its lots and reads again until the two agree, so a return clearing
between them is never missed; if they keep changing, the approval is refused
and the queue shows the row as changing.

**Earlier own-money grants** (the 22 Nov 2026 acceptance item,
`xero-cash-credit-earlier-grants.ts`). Nothing links an ordinary "Member's
own money" grant to the overpayment it repaid, so every such grant, or one
from before grants named an account, approved or pending, to the member
linked to the document's contact on or after the document's date counts
against the document and is held back from conversion. It counts net of what
officers deducted from its own credit (#5682, below), and in full however much
was spent or voided. Finance cannot override the hold-back (lane decision, 2
Dec 2026): for other money, it applies the document by hand in Xero. Receipt grants count too, even for a different
amount. The app's own receipt is never converted. In the opposite order, the
approver must confirm that the grant is different money from the open or
converted documents on the contact and every document behind a lot the member
holds; an app receipt with no balance left is not listed, and one function
builds the list and its snapshot. A grant to another member,
such as a family member, not linked to the document's contact is not detected.
The document's contact must still be the member's linked contact at
conversion. The saved contact and date determine which grants count. A possible
second record of an app receipt also depends on the original total, not the
remaining balance. Under the document key, `loadXeroCashCreditBacking` checks
these three fields on the same row it uses for matching. Finance can edit all
three in Xero. An allocation or refund locks an overpayment's date and amount;
either of those, or reconciling it, locks a prepayment:
[overpayments](https://central.xero.com/0/article/Edit-or-void-a-sales-overpayment),
[prepayments](https://central.xero.com/0/article/Edit-or-void-a-sales-prepayment).
So a difference from Xero stops approval until a refresh (ALP-1278, ALP-1292).
A date on only one side differs. With neither date, no grant or receipt is
excluded by date. The reader rejects a missing total. Requests use the last
refresh, while approval uses the fresh balance without requiring the saved
balance to match. The app's own receipts are still compared by the date and
total last saved for them (ALP-1297). Approval writes
one positive lot stamped with the document and queues nothing for Xero.

**What a deduction takes off a grant** (#5682,
`xero-cash-credit-grant-deductions.ts`). Only cents taken from the grant's own
credit count, and which those are depends on the credit:

- with its own Xero receipt: deductions stamped with that receipt;
- on a Xero credit note: the correction lines on that note that still stand,
  when the grant's credit is the only one it funds. The note's write-down rows
  are replayed in the order they were written, and a row that gives cents back
  (a cancelled correction, one undone in Xero, or outside spending that came
  back) comes off the deductions first, because it does not say whose cents
  returned. The note's net write-down is not used: outside spending would stand
  in for a deduction that was undone, and those cents could be converted beside
  the ones the member got back. The mirror writes only the net change since its
  last row, so an undo is missed by as much as was spent outside the app with no
  row of its own: between the same two readings the mirror acted on (it waits
  while a correction or a booking's use of the note is in progress), or on
  credit already drawn on a booking or gone from the member's balance. A shared note does not say whose cents went, so nothing is counted;
- with neither: the noteless deductions `freeCreditLots` places on it, up to
  what was deducted since the credit was written.

A deduction whose Xero correction is still queued can be cancelled, so it ends
the advice to deduct but frees no room to convert until it completes. The app
cannot tell a deduction that removes a duplicate from one made for another
reason, such as a fee: both free the same room.

**A mark that an overlap was sorted in Xero** (#5682, `INV-PAY-187`,
`xero-cash-credit-overlap-mark.ts`). When finance settles the held-back cents
by hand in Xero, the balance falls and the grant reads as credited twice though
the member holds the right money. Xero does not say which grant a refund or an
allocation was for, so two officers do: a request naming the grant's request
and the document (`overlapGrantRequestId`, `overlapXeroCashCreditId`), for an
amount, through the same two-person approval. Approval reads the document from
Xero first, as a conversion does; a document Xero no longer holds open counts
as a zero balance. With no named deduction on the
document, the most a mark may name is the grant's cents beyond the hold-back
that left Xero's balance outside the app. That can be more than the
advice to deduct, which stops at the converted credit. A mark writes no
credit, journal entry, Xero operation or member notice, only an audit row. An
approved mark ends the advice to deduct for its cents of that grant on every
document and never frees room to convert. So where finance settles the
held-back part before the rest is converted, that room stays lost and no mark
is offered; the queue tells officers to convert first, and the guide says how to
put it right. While a mark waits, the
approval screens show the second officer what the document held at the last
refresh, how much had left it outside the app beyond approved marks and the
credit converted from it, and any converted credit Xero no longer holds, which
no mark settles (`overlapMarkXeroFigures`). Those amounts are left out when the
queue would not judge the reading, and showing them makes no Xero call.

**A deduction that names its duplicate** (#5682, ALP-1205, `INV-PAY-187`,
`xero-cash-credit-named-deduction.ts`). An ordinary deduction takes the
member's oldest credit, which may be goodwill or another overpayment's. This
one stores the same two names as a mark, on a negative request, and takes only
credit converted from the named document (`planNamedCreditDeduction`), as the
same document-stamped row. Its cap (`namedDeductionCapCents`) is the least of
the grant's own open advice, what the document lets such deductions take now
(`deductibleCents`) and the member's free credit from the document. That second
figure is the document's advice for approved grants, less any booking's use the
app has not recorded, and nothing while Xero still holds an approved mark's
cents. Beside a named deduction a mark is capped at what left Xero beyond it.
One sum leaving Xero would otherwise answer both, and the page would ask for it
twice. The refusals and the page share their words
(`xero-cash-credit-duplicate-limits.ts`). Approved, it answers the advice for
those cents of that grant on every document. What it puts back on the document
is not room to convert: the queue lists it as already deducted, for finance to
resolve in Xero. Approval reads the document from Xero first; the deduction
itself sends nothing there.

**Out of step with the app.** The queue lists, above the table, each document
whose credit disagrees with Xero (`xero-cash-credit-mismatches.ts`, from the
same backing figure and the last refresh): the app holding less than Xero
after a deduction; Xero holding less than the app, refunded, voided or applied
by hand in Xero, a zero balance included, and such a document stays listed;
backed credit held by a member whose Xero contact is not the document's,
after a member merge, which Xero will not allocate; and an earlier own-money
grant that may be the same money, in two parts worded apart: the part the
conversion's hold-back covers (the smaller of the grant and the held-back
cents), and the possible duplicate of converted credit (the smaller of the
converted credit Xero still backs and what the grant exceeds the hold-back
by, less its approved marks), never counting cents already listed as deducted.
Beside the possible duplicate the queue names each approved grant it may come
from (`duplicateAdvice`), which is where a mark is asked for. The balance checks wait while credit is returning, and for a
refresh taken after the document's slices last changed; a refresh
stamps a document it still finds at zero too, so a zero balance is never left
stale behind a later spend. Nothing is corrected automatically; each clears when Xero and the app agree again.

**No expiry, no pay-out.** Member credit has no expiry and the app has no path
that pays credit out to a member, so backed credit leaves only by a spend, an
officer's deduction or a member merge, each covered above.

### A member's own money recorded as a receipt (#5527)

`INV-PAY-174` is the rule (owner decisions F1 and F2). A positive "Member's
own money" request names where the money arrived: the bank
(`memberOwnMoneyReceiptAccount`, no default and no fallback, so the choice is
unavailable while unset) or the Stripe account (`stripeBankAccount`). Approval
writes the lot and one `OWN_MONEY_OVERPAYMENT` operation in one transaction,
freezing the account's code, the member's contact and the club's date
(`own-money-receipt.ts`, `own-money-overpayment-payload.ts`).

**Identity.** The operation's key is `member-credit:<lot>:own-money-overpayment:<cents>:<code>:v1`,
the receipt's reference `App credit <lot>`. The worker
(`xero-own-money-overpayment.ts`) creates a `RECEIVE-OVERPAYMENT` bank
transaction into that account, NoTax, one line, no sales account. Xero gives
it two ids: the bank transaction's (`XeroCashCredit.xeroBankTransactionId`)
and the overpayment's (`xeroDocumentId`, which allocations name).

**Replay.** A stamped lot completes the operation and sends nothing. The two
links on the lot, written as soon as a receipt is known, are used next. Failing
those, Xero is searched by reference before any write, so a lost reply after
the idempotency key has expired adopts the receipt Xero already has. One exact
match (type, contact, cents, account, reference, both ids) is adopted; several,
only removed ones, or any difference end the operation PARTIAL, linking and
creating nothing. A receipt not yet posted follows the lot's owner (a merge
before then moves it with the credit); a posted one on another contact is
never moved. The operation cannot be marked
resolved; finance fixes the cause in Xero and retries.

**The stamp.** The snapshot row is written first with the lot and the bank
transaction on it (a refresh may already have written the row: they are added
only where unset). One transaction then re-checks the claim, takes the lot
owner's credit-ledger key then the document's key, and stamps the lot with the
completion ([locking guide](../CONCURRENCY_AND_LOCKING.md#a-members-own-money-as-a-xero-receipt-the-owners-key-then-the-documents-key-5527)).
The member can spend immediately. Until the stamp, Xero allocation waits:
the invoice stays short by that amount and no substitute credit note is minted.

**Conversion cap.** `conversionRoom` is none for the app's own receipt, even
after a deduction (`APP_RECEIPT`), none on a contact with a receipt not yet
stamped (`RECEIPT_PENDING`), and none for another overpayment on the contact
with the same total dated within 14 days of a receipt
(`POSSIBLE_RECEIPT_DUPLICATE`; the receipt's own contact, or the one now linked
to its member, because a used-up receipt keeps the contact it was saved on),
which the queue flags without advising a deduction. The refresh reads each receipt's reconciliation, open or spent in
full (PAID), until it is reconciled, its bank transaction reads DELETED
(`bankTransactionDeletedAt`, final) or 90 days pass; one Xero still says is
unreconciled 30 days after its date is flagged `RECEIPT_UNMATCHED`
(`own-money-receipt-findings.ts`, one derivation for both).

**No revenue until an invoice.** The receipt sits in Accounts Receivable.
Spending the credit allocates the overpayment to the booking's invoice as any
backed credit is spent (below), so the income is the invoice's sales account.

**Not converted here.** Own-money grants already raised as credit notes on
`hutFeeRefunds` stay as posted: changing posted Xero documents is an owner
question (#5527), not built.

### Spending and returning backed credit (#5204)

Credit backed by an overpayment or prepayment is the member's own money
already in Xero, so spending it **allocates the document to the booking's
invoice** and never mints a credit note (owner decision, 17 Nov 2026).
Cancelling **removes that allocation** (owner decision, 18 Nov 2026).
`INV-PAY-167` is the rule; this is how it is built.

**The slice.** `MemberCreditCashAllocation` holds one row per backed lot and
booking: the cents held on the invoice (`heldCents`), the cents handed back and
not yet returned in Xero (`returningCents`), a `generation` and the Xero
allocation's id. `xero-cash-credit-slices.ts` is the ledger side, written
inside the caller's transaction; `xero-cash-credit-allocation.ts` is the Xero
side, run by the outbox with every Xero call outside a transaction.

**The spend.** The applied-credit allocation engine plans backed lots as
slices beside its credit-note allocations, and the same
`APPLIED_CREDIT_ALLOCATION` operation (a card booking's `BOOKING_INVOICE`
operation) calls `spendCashSlicesForBooking`. It reads the document first. A
document on a different contact from the invoice fails
`CASH_CREDIT_CONTACT_MISMATCH`, and one that no longer holds the cents, or
that Xero no longer returns, fails `CASH_CREDIT_EXHAUSTED`; both send nothing.
Otherwise it allocates under an idempotency key built from the slice, its
cents and its generation, and stamps the allocation's id with a guarded
update. An allocation Xero itself refuses with a 400 fails
`CASH_CREDIT_SPEND_REFUSED`, with Xero's reason. A run that died between the
two adopts the allocation Xero already lists.

**The return.** A restore of applied credit (cancel, hold expiry, a later
give-back) moves the cents from held to returning in the same transaction that
restores the credit, records which restored credit row they belong to
(`MemberCreditCashReturn`), and queues one `APPLIED_CREDIT_CASH_RETURN`
operation for it (`INV-PAY-019`). The worker, `returnCashCreditForBooking`,
takes each slice in turn: read the document, delete the allocation, read back
to confirm, clear the returning cents and raise the generation under the
member's credit-ledger key, then allocate again whatever the club keeps under
the raised generation's key and stamp it as the spend does. The removal is
recorded before the kept cents are allocated again, so an allocation Xero
holds that a slice has not recorded is always worth the slice's held plus
returning cents, however many hand-backs land before the next run; a return
that fails at the re-allocation leaves the kept cents held and unallocated,
and its retry resumes there. A document Xero no longer returns confirms
nothing: the return fails and the slice keeps its returning cents. A crash at
any step resumes without a second allocation. Because the generation rises, spending the same cents again later
is a new request to Xero, never a replay of the removed one. Removing an
allocation reopens the invoice by that much. Only the never-captured cancel
and the hold expiry raise a clearing note of their own, sized after the
restore so it includes the returned cents, and they tell the restore so
(`callerClearsInvoice`). Every other restore (a capacity cancel, a captured or
part-paid cancel, the orphaned-credit heal) and a give-back on an already
cancelled booking have the return queue a clearing note for the returned cents
once Xero confirms them.

**The clearing amount.** `invoice-clearing-amount.ts` subtracts the cents still
held, beside credit-note allocations, through one loader (`INV-PAY-017`):
`max(0, finalPrice + changeFee - noteAllocations - heldCashCents)`. Cents on
their way back are not subtracted, and cancel and hold expiry read the figure
after the restore.

**Nothing clears early.** A modification credit note on the payment goes back
to PENDING while a return is PENDING or RUNNING, and fails as held, with the
return's reason, while one is FAILED or PARTIAL. So the invoice is never
cleared while Xero still shows the credit allocated to it.

**A deduction takes backed credit last** (`INV-PAY-173`, owner decision 3 of
17 Nov 2026). An officer's deduction (`INV-INT-045`) takes the member's
unbacked credit first, then credit-note credit, and only then what the backed
lots still hold free, oldest first, as a negative `ADMIN_ADJUSTMENT` row stamped with the
document (`xero-cash-credit-deductions.ts`). The loader places it on the
document's oldest lot with free credit, treating a booking's held cents as
drawn even on the engine's retry of that booking, so a retry re-plans the
slice it committed rather than diverging from it. Nothing is sent to Xero: the
money stays on the document there, the free-credit loader takes the row off
the document's lots, oldest first, so it cannot be spent, and the finance
queue shows the document as out of step until finance resolves it. Cents
still on their way back cannot be deducted until the return finishes, and a
request that would both correct a credit note and take backed credit is
refused, because cancelling that correction would hand the backed cents back
as unbacked credit. Cents held on a booking do not stop a deduction of the
member's other credit.

**A noteless deduction writes unbacked lots down** (#5204 review,
`admin-credit-noteless-deductions.ts`). An officer's deduction of unbacked
credit is a negative row with no note and no document. `freeCreditLots`
takes the member's net of those rows off their lots with neither a note nor a
document, oldest first, after slices, with a retried booking's own slices set
aside as for a backed deduction. Before, a deducted lot still read free, and
the planner, drawing oldest first, could mint a note from it ahead of a backed
lot, stranding the overpayment. Every member's free lots change with it:
where an old deduction overlapped unbacked credit, the engine now draws the
next lot (an existing note, say) instead of minting a new one.

**A card invoice operation waits for a return.** A card booking's invoice
operation runs the applied-credit allocation itself. When that allocation
only has to wait (an overpayment return on the payment is unfinished), the
outbox's run (`allocationWaitReturnsToQueue`) keeps its outcome on the row
and is given back to PENDING instead of failing; the next pass replays
against the linked invoice, allocates, and completes with the kept outcome.
A run whose payment write or invoice email failed, or an officer's inline
retry, still fails as before.

**A refusal stops for finance** (`INV-PAY-168`, `xero-cash-credit-refusal.ts`).
A return Xero refuses with a 400 fails the operation: a lock date or closed
period as `CASH_CREDIT_RETURN_PERIOD_LOCKED`, with the owner's exact words
("Xero could not return this credit because the accounting period is locked or
closed. Finance needs to resolve this in Xero, then retry. The invoice has not
been cleared."), anything else as `CASH_CREDIT_RETURN_REFUSED` with Xero's own
reason. A return refused when it allocates again the cents the club keeps
says the credit itself is back, and leaves those cents held with no
allocation, so the finance queue and the repair check still flag them. The
repair check never retries one of these five codes by itself; an officer
retries from Xero operations once the cause is fixed. A return cannot be
marked non-replayable or resolved by hand: every clearing note on the booking
waits for it, so a retry is the only way out.

**Spent credit is not a payment.** Xero lists the app's allocation on the
invoice exactly as it lists member money an operator applied from an
overpayment in bank reconciliation, and the readers of an invoice's cash count
the latter as a payment (`invoice-cash-evidence.ts`). They take the app's own
cents off first, per Xero document (`invoice-app-cash-allocations.ts`: every
cent the booking's slices hold or are still returning). A paid invoice's reader
takes the larger of two readings, before the invoice is fetched and after: a
return that finishes in between has cleared its cents while the fetched copy
still lists them, and one reading would count them as a transfer (ALP-1131). So a hold expiry and
a cancel do not find a payment in the credit the member spent
(`INV-PAY-107`), and a paid invoice's receipt is its transfer alone
(`INV-PAY-125`). What an operator applied beyond those cents, or from any
other document, still counts.

**After a captured booking's cancel.** A card booking's invoice stands as paid
when it is cancelled, so the engine may still run for it, for example on a
retry of an allocation that failed before the cancel. The cents its slices
still hold and the cents the cancel handed back are answered for already, by
the allocation that stays and by the return's clearing note, so the engine
plans only what is left (`leftToPlanAfterCapturedRestore`), and only from lots
no overpayment backs, and stamps the applied rows: the returned overpayment is
free credit again and is never spent on the cancelled invoice. A cancel that
landed before the engine's first plan found no slice to hand back, so that
first plan hands back what the cancel restored in the same transaction that
writes its slices (`handBackRestoreAheadOfFirstPlan`), never more than the
restored credit row still has free; the spend then leaves those cents to the
return, which keeps only the fee allocated.

**Readers of the applied rows.** A booking's `BOOKING_APPLIED` rows count
backed cents too, and no credit-note allocation ever holds them. The two
readers that size note allocations from those rows take the backed cents off
through `loadCashCoveredAppliedCents` (`invoice-clearing-amount.ts`): the
unpaid cancel's note-slice check
(`repairLegacyAppliedCreditNoteAllocationsForBooking`) and the inbound
credit-note allocation reconcile (`credit-note-repairs.ts`).

**One judgement, two readers.** `cashCreditProblemsForBooking`
(`xero-cash-credit-problems.ts`) decides what finance has to look at, from the
slices and the payment's operations:

| What it finds | Repair check finding | Severity |
| --- | --- | --- |
| A return that failed | `CASH_CREDIT_RETURN_FAILED` | critical |
| A spend whose operation failed | `CASH_CREDIT_SPEND_UNCONFIRMED` | critical |
| Held cents not yet allocated, on a document a later refresh shows too small | `CASH_CREDIT_SPEND_UNCONFIRMED` | warning |
| Cents returning with no return operation left to run | `CASH_CREDIT_XERO_ALLOCATION_UNRESOLVED` | warning, report-only |
| An allocation still recorded on a slice that holds and returns nothing | `CASH_CREDIT_XERO_ALLOCATION_UNRESOLVED` | warning, report-only |

The finance queue reads the same judgement: each row of
`listXeroCashCreditQueue` carries `problems` (the message, the booking, the
cents and the operation to retry), the page lists them under **Needs
attention** above the table, and a document with a problem stays listed even
when Xero shows it fully used.

**Stated limits.** No live Xero call was made to build this either: the
allocation and delete calls rest on the vendored `xero-node` SDK and the
in-repo Xero fake, and the owner's demo-company pass is where Xero's own
answer to removing an allocation is confirmed. The last two findings are
judged from the app's own records, not a fresh read of the document.
