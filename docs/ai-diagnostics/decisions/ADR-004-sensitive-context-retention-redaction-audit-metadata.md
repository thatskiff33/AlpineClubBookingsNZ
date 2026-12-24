# ADR-004: Sensitive-Record Context, Retention, Redaction, and Approved Audit Metadata

## Status

Accepted — the owner-ratified AID-1 foundation merged through PR #2529 on
2 August 2026.

**Amended 18 December 2026** by owner decision (Sekreton ALP-945), relaxing D9 of
12 August 2026: §1 below, and one new value in §4's consent-outcome enum.
**Amended again the same day** by owner decision (Sekreton ALP-946): the name recorded
against an audit event, [below](#who-an-audit-event-was-recorded-against-owner-decision-18-december-2026).

**Governance:** no implementation child (#2371–#2379) may weaken the contract in
this ADR without an owner decision recorded on-repo.

## Context

Diagnostics reads operational records that contain personal data: members,
family relationships, bookings, payments, deletion requests. The Page help
precedent is strict — it stores only a question's *character count*, never its
text (`src/lib/ai-assistant-usage.ts:12-14`), and redacts any provider error
before it is persisted (`redactSensitiveText`, lines 252-256). Diagnostics
handles far more personal data than Page help, and its results are, by design,
sent to a third-party model provider (ADR-006). Two things therefore need
explicit contracts: **what personal data is ever surfaced**, and **what is ever
written down about a Diagnostics session**.

## Decision

### 1. Sensitive record context is opt-in per invocation

Diagnostics does not sweep personal data into the model's context by default. A
tool that returns personal fields about an identifiable person (a member's
contact details, a family's membership, a payer's ledger) surfaces them **only
when the operator has explicitly included that specific record** in the request —
an affirmative, per-invocation inclusion, never an ambient "here is everything
about everyone on this page". Absent explicit inclusion, tools return
non-identifying aggregates (counts, states, timings) or an explicit "personal
detail omitted — include the record to see it".

Inclusion never overrides ADR-002: a tool still fails closed unless the caller
holds the governing `area:view`, and unrestricted bulk PII export is not a
capability Diagnostics offers at any permission level.

#### What counts as explicit inclusion (owner decisions, 18 and 19 December 2026)

The owner relaxed how inclusion is given, not that it is required. Four things
changed. The one-hop bound still decides **which** records are in a question, and
what it reaches with no tick is now wider, by a decision of its own (item 1):

1. **Choosing a record is the inclusion of that record's state.** Pressing a row's
   stethoscope, or being on a member's own page, lets the assistant read that
   record's statuses, dates, amounts, counts and record ids with no tick. The panel
   shows "Asking about: …" for as long as it holds a record, with a Clear for a
   chosen row. A record the address names has no Clear; leaving the page is the
   way out.

   **The same holds one step out, with no tick at all.** A read of the chosen
   record's state brings in the records directly linked to it, and their state can
   then be read too: for a chosen booking, its owner's membership eligibility,
   subscription status and Xero contact link, its payment, and its parent or linked
   bookings. These reads return identifiers, dates, codes, counts and amounts only.
   Before 18 December every such read needed the personal-details tick, so this is
   a widening, and the owner decided it separately:

   > DECIDED, 19 Dec 2026 (owner, decision pop-up in the Sekreton lane session): "Yes, one step (Recommended)". With no tick at all, the assistant may read the state of records directly linked to the one chosen, one step only (identifiers-only reads). Names, emails and typed text still need the personal-details tick.

   That is a decision pop-up record, posted by the lane on
   [pull request #5860](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5860#issuecomment-7845491654).
   It settles only this question. One step means one: a linked record brings in
   nothing further.
2. **The personal-details tick is kept for names, email addresses and typed text.**
   Which tool is which is declared once per registry entry (`personalDetail`) and
   read through one function (`requiresPersonalDetailsTick`).
3. **Both ticks hold for the conversation.** They used to reset after every question
   (D9). A ticked box now shows as a badge with its own Clear; Start again clears
   both. The server still grants per request and stores nothing — the browser sends
   a held tick again with each question, and a reload loses it.
4. **A record found by an exact search may join a question**, while the search tick
   is on: at most three per question, from exact search modes only (reference, id,
   exact email address, provider reference), with no automatic hop from a found
   record. **These bounds are the lane's reading, not the owner's wording.** The
   owner's recorded answer on search was the free text "GO broader", to a question
   whose broader option read "Any exact search result: any result from an exact reference, id or email search joins, up to three, with no further hop". The lane read "GO broader" as that
   option, and the option's text is what set the cap of three, exact modes only and
   no further hop. That a searched record lasts for one question only is the lane's
   choice.
   An exact mode can match more than one record — a booking reference is the first
   eight characters of an id, and a dependent can share a parent's email address —
   and each match takes one of the three places.

When a read is held back, the answer's provenance line names the one control that
would have allowed it, using the same label constant the panel renders.

#### Who an audit event was recorded against (owner decision, 18 December 2026)

> DECIDED, 18 Dec 2026 (owner, decision pop-up in the Sekreton lane session): fix, loosen and simplify AI Diagnostics. This item relaxes the AuditLog actor exclusion and adds email delivery evidence, as the owner chose.

That is a decision pop-up record, carried on Sekreton task ALP-946. There is no GitHub
comment for it.

An audit event is not a record an operator can choose, so inclusion cannot bound this
read. One closed exemption (`personalReadExemption: "audit_event_actor"`, held by
exactly five entries) puts these in its place:

- the **personal-details tick**, which now also allows these lookups, but only when it was
  made under the wording that says so: a tab opened earlier is refused them;
- **three events a question**, across the five entries together, found or not;
- the areas and audit categories of the event's own domain;
- one name and no id, so the answer joins nobody to the question by itself. With the
  search tick on and access to Membership, the name can be searched for like any other, and
  an exact search on what that finds can join the member, as one of the three it allows.

**These bounds are the lane's choice, not the owner's wording**, and so is the hedge that
every surface carries: the name is the member recorded against the event, who may be
the person it was about.

The same decision added email delivery evidence. That read needed no exception: it is
an ordinary `identifiers_only` read of one record in the investigation.

#### Still refused, and why

| still refused | why |
|---|---|
| any record that was not chosen, not found by an exact search, and not one hop from a chosen record | the investigation is bounded to what the operator pointed at; without the bound a question about one booking is a walk of the membership graph |
| any automatic hop from a searched or derived record | one hop is the depth bound; a second hop has no natural stop. A linked record is read only if the operator chooses it or an exact search of its own finds it ([below](#what-the-gate-does-not-check)) |
| names, email addresses and typed text without the personal-details tick | state explains why a booking is stuck; who the people are is a separate thing to send a provider, and the operator decides it |
| a fourth audit event's recorded member in one question, or any of them without the personal-details tick | the read is outside the investigation, so the count and the tick are what bound it |
| the member id behind that name, and an audit row's summary, details, metadata and network fields | the id would be a key into other reads; the rest is unbounded text, and the database role cannot read it |
| an email's address, subject line, wording, error text and message ids | whether it was sent does not need them, and the database role cannot read them |
| any search without the search tick | a search returns lists of people, and is how a model would otherwise choose its own subject |
| joining the hits of a name, mobile, owner, lodge-night, bank-reference or amount search | none names one record: a prefix or an amount matches many, so joining them would be a bulk read by another name. One of them can still be found again by an exact search, inside the cap ([below](#what-the-gate-does-not-check)) |
| a fourth searched record in one question | the cap is what bounds how far text somebody else wrote can steer the assistant |
| anything outside the caller's own areas | ADR-002; inclusion never widens authority |

#### What was accepted, and by whom

- By the owner (19 December 2026, quoted in full above): with no tick at all, the
  assistant reads the **state** of records directly linked to the chosen one, one
  step only. So choosing one booking sends a provider the state of its owner's
  membership and of its payment, without the operator ticking anything. Names,
  email addresses and typed text are not part of that.
- By the owner's "GO broader", as the lane read it: with search on, **the
  assistant — not the operator — chooses** which
  exactly-searched record to read. Stored text (a guest name, a bank reference) can
  steer it to read up to three other records' state per question, and their names
  while the personal-details tick is held. That is bounded by the exact-mode rule,
  the cap, no automatic hop, the caller's own areas and inert answer rendering (ADR-008),
  and is abuse case AC10 in the [threat model](../threat-model.md).
- **A held tick also covers records chosen or found later** in the conversation.
  The badge is the control, and the tick's description says so before it is ticked.
- By the owner's ALP-946 decision, inside the lane's bounds: with the personal-details
  tick held, **up to three people a question can be named who are in no selected
  record**, from any event id the assistant holds in a domain the caller may read.
  They are on top of the three searched records. This is abuse case AC11.
- The lane's choice, not the owner's: a searched record joins for **one question
  only**; a follow-up has to find it again or the operator has to choose it.

#### What the gate does not check

Written by the review of ALP-945, not by the owner: it states what the code does
so that nothing above is read as a stronger promise.

**Nothing checks where the assistant got the identifier it searches for.** The
option the lane read "GO broader" as has no check against what the operator typed,
and there is none against earlier results either. So with the search tick on:

- a name, mobile, owner or lodge-night search joins nothing, and its rows show
  record ids; an exact search for one of those ids then joins that record;
- a searched record follows no link, and its rows show the ids of what it is
  linked to; an exact search for one of those ids then joins that record.

Each such record costs an exact search of its own and one of the three places, so
the figure in the option the lane built — at most three records nobody chose, per
question — still holds, and it is the only bound on **which** records those are within the
caller's own areas. The exact-mode rule and the no-hop rule do not keep any
particular record out. An operator who leaves the search tick off keeps every read
to the record they chose and, one step only, what is directly linked to it (the
linked records' names only with the personal-details tick); the tick's description
says the assistant "may look one up from a list or from a record it already
found".

Tightening this would mean tracking what earlier results showed and refusing to
join on it, which also stops the assistant finding a searched booking's payment.
That is a new owner decision, not a fix.

### 2. Redaction before anything leaves the substrate

- **To the provider:** only bounded, typed excerpts go to Anthropic (ADR-003).
  Secrets are never in scope (ADR-001), and free-text fields pass through the
  shared redaction (`redactSensitiveText` / `redact-sensitive-json`) so that an
  API key, token, or obvious secret pattern embedded in a note is stripped before
  it is sent.
- **To the operator:** the answer is scoped to what the operator was already
  entitled to read in the admin UI (ADR-002); Diagnostics is not a side channel
  around field-level admin redaction.

### 3. Retention: session content is ephemeral; only metadata persists

- The **prompt, the model's answer, tool arguments, and tool results are not
  persisted.** They exist for the lifetime of the request and are discarded.
- The provider-side retention is whatever the club arranges with the provider on
  its own account (ADR-006 §3); the application sends no retention instruction.
- The only durable records are the metering and audit rows of ADR-001 §3, which
  carry the approved metadata set below and nothing else. They follow the
  platform's existing audit-log retention
  ([`AUDIT_RETENTION_ARCHIVE_RUNBOOK.md`](../../AUDIT_RETENTION_ARCHIVE_RUNBOOK.md)).

### 4. The approved audit metadata set (exhaustive)

A Diagnostics audit/metering row may record **only**:

- **tool id** — which capability ran (a registry key, not free text);
- **auth outcome** — allowed / denied, and the area/level checked;
- **row count** — how many rows a query matched;
- **byte count** — the size of the excerpt returned;
- **timing** — started-at, duration;
- **hash** — a stable, non-reversible hash of a query key or record reference
  where correlation across rows is needed without storing the identifier itself;
- **consent outcome** — the per-invocation §1 decision and what it was about:
  which channel invoked the tool, whether the inclusion was not-applicable /
  not-reached / granted / refused, the **kind** of record it concerned, whether the
  operator selected that record, the server derived it, an exact search found it, or
  this investigation did not cover it at all, and the state of the two per-request
  ticks (personal details, people search). Every one a closed enum or null, and
  **never** the record id itself. *(Amended for AID-7a, #2785 — the six fields are
  named in the implementation note below, which is the only place they are listed.
  Amended 18 December 2026 for one new enum value, `search_joined`, in
  `consentRecordOrigin`: no new field, no new column, no migration.)*;
- the metering fields of ADR-001 §3 (model, token counts, integer-cent cost,
  success/failure).

A row may record **none** of: raw tool arguments, raw tool results, the prompt,
the model's answer, raw provider payloads, credentials, or unrestricted personal
identifiers (a member's name, email, or raw id where a hash suffices). This
mirrors and extends the Page help "never store the question text" rule.

## Implementation note — how §1 is enforced in the tool channel (AID-7a, #2785)

This note records how the decision above was implemented. It changes it in exactly
one respect, deliberately and with the authority to do so: §4's approved set gains a
**consent outcome** bullet, per #2785's scope item 3 and the owner's 11 Aug 2026
decision on #2378 that the people-search tick "be recorded in the durable audit
metadata". The bullet is in §4 above; the fields are named once, here.

**The tool channel takes §1's SECOND branch.** §1 offers two ways to behave absent
explicit inclusion: non-identifying aggregates, **or** an explicit "personal detail
omitted — include the record to see it". Field-level omission would mean a second
projection for every flagged entry, doubling the surface every pack review has
already covered, so the tool channel refuses the invocation instead and returns
exactly that notice as its operator sentence
(`sensitive_consent_required` → evidence state `personal_details_required`). The
case reports itself incomplete. The page-context channel is unchanged and still
omits fields.

**The bound is about RECORDS; the tick is about names.** An entry that reads one
named record is refused for a record outside the investigation whatever its rows
carry (`record_not_included` → `consent_required`), because per-record evidence
about an identified subject is what §1 bounds. The personal-details tick is the
additional condition on the entries classed `names_or_free_text`. Since 18 December
2026 the gate asks the two questions in that order and each refusal has one cause, so
each evidence state names one control: the record's button, or the tick. An entry
classed `identifiers_only` runs for a record in the investigation with the tick off,
and its audit row says so (`sensitiveInclusion: "granted"` beside
`recordConsentTick: "withheld"`). A refused **search** has its own state,
`search_consent_required`, naming the tick that would allow it.

**The five event-actor entries name no record, so the gate asks them two other
questions** (ALP-946): is the personal-details tick on under its current wording, and has
this question already made three such lookups. The first refusal is `sensitive_consent_required`; the second is
`event_actor_limit_reached`, which maps to the evidence state `limit_exceeded`. That is a
new value in the failure reason the audit row already stores: no new field, no new
column. The row's record kind and origin are null, because there is no record.

**The ledger is per QUESTION, over a bounded investigation, and enforced as such.**
(The ticks hold for the conversation in the browser; the ledger does not.) A single
`{recordKind, recordId}` consent cannot drive a tool graph whose flagship
investigation crosses record kinds by the registry's own authored guidance. So
consent is a server-held ledger (`src/lib/diagnostics/tools/consent.ts`), built for
one request and discarded with it: seeded only from records the operator selected
and the server re-resolved under their own authority, extended only by absorbing the
projected fields an entry **declares** as related-record refs after a successful,
authorised, audited call, and bounded to **one hop** from an operator selection.
Since 18 December 2026 it also admits, with origin `search_joined`, up to three
records an exact search found — and derives nothing from them. The
model can never write to it, and it binds itself to the first tool session it serves
and refuses a second, so a multi-turn loop cannot carry one question's consent into
the next. This is what epic #2369's owner comment authorises —
"for an explicit bounded investigation the agent may receive the personal and
financial information reasonably required… the restriction is against unrestricted
or bulk access".

**Record search is a separate, explicitly granted capability.** The four search
entries return bounded LISTS of people, bookings or payments, which is how a model
would otherwise choose a subject for itself. They are declared `operatorOnly` and run
only as an `operator_action` invocation, or — on the owner's decision of
11 Aug 2026 (#2378 Q2) — as a model tool call on a request where the operator ticked
an explicit people-search box, off by default and never persisted server-side. (The
`operator_action` channel is test-only today — AID-8 F5, see `tools.md` — with no
production caller; a future operator-action invoker must re-verify its authorization
and consent on that path.) The gate is a
typed, server-owned invocation channel on the executor's input, not the free-form
`surface` label.

**The six fields §4's consent-outcome bullet covers** are `invocationChannel`,
`sensitiveInclusion`, `consentRecordKind`, `consentRecordOrigin`,
`recordConsentTick` and `peopleSearchTick` — every one a closed enum or null, and
narrowed at the executor rather than trusted from the caller, so the "no free text"
property holds of the row and not only of the type. Four of the six are this
invocation's own authorisation outcome, which §4 already permitted; the two TICKS are
request-level state and are recorded on every row, because "was the assistant allowed
to read personal details / look people up during this question" is answerable only if
the rows that did **not** use the permission carry it too — which is why the amendment
above was needed rather than a reading of the existing bullet. The record tick was
added by the #2785 delta review, with `consentRecordOrigin` now kept on the refusal
path as well: without both, the three causes of a consent refusal — nothing to
resolve, a record outside the investigation, a selected record with the box unticked
— collapsed into one indistinguishable row, so "the model asked about a record the
operator never included", which is the injection signal the ledger exists to produce,
read the same as "the operator forgot to tick a box". **No subject record id is
recorded**: `argsHash` already pins which record non-reversibly, and adding the
identifier would put an unrestricted personal identifier into a 24-month row, which
§4 forbids. Without these fields a consented read and an unconsented one were the
same durable row.

## Consequences

### Positive

- A Diagnostics session leaves an auditable trail (who ran which tool, allowed or
  denied, how much data, how long) without that trail itself becoming a personal
  -data or secret store.
- Personal data reaches the provider only when an operator deliberately included
  a specific record — or, since 18 December 2026, turned search on and so let the
  assistant include up to three exactly-searched records per question — and only
  within their own read authority.

### Negative

- Post-hoc debugging of "what exactly did the model see" is limited by design —
  the trail is metadata, not transcript. Reproduction relies on re-running with
  the same inputs, not reading a stored answer.
- Every tool result shape must separate "identifying" fields (opt-in) from
  "aggregate" fields (default), adding modelling work per tool.

## Related

- ADR-001 (named write list; no raw credentials/PII/payloads)
- ADR-003 (bounded excerpts; observed-at and citation)
- ADR-006 (provider disclosure; retention arranged on the club's account)
- [Threat model](../threat-model.md) — "Information disclosure" and "Repudiation".
- [`AUDIT_RETENTION_ARCHIVE_RUNBOOK.md`](../../AUDIT_RETENTION_ARCHIVE_RUNBOOK.md)
