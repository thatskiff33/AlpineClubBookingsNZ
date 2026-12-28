# AI Diagnostics tool substrate (SELECT-only)

The typed, server-owned, read-only tool substrate that lets AI Diagnostics
retrieve **bounded operational evidence** from the database. Delivered by AID-5
(issue #2374) under epic [#2369](README.md).

Contracts: [ADR-001](decisions/ADR-001-separate-admin-only-diagnostics-product.md)
(read-only, no model SQL),
[ADR-002](decisions/ADR-002-admission-and-per-tool-authorization-lattice.md)
(per-invocation `area:view`),
[ADR-003](decisions/ADR-003-untrusted-evidence-classes.md) (results are untrusted
evidence),
[ADR-004](decisions/ADR-004-sensitive-context-retention-redaction-audit-metadata.md)
(approved audit metadata only),
[ADR-005](decisions/ADR-005-budget-rate-limits-tool-loop-fail-closed.md) (bounded
loop, fail closed),
[ADR-007](decisions/ADR-007-least-privilege-select-only-database-credential.md)
(the least-privilege credential).

Code: `src/lib/diagnostics/tools/`. Operator setup:
[`deployment.md`](deployment.md).

## The one invariant

**The model never supplies SQL.** It cannot write a query, extend one, or name a
table. A tool is a server-owned record that pairs a fixed SQL text with a fixed
parameter binding, a fixed projection, fixed row and byte ceilings, and a fixed
admin-permission requirement. The model may only:

- choose **which** registered tool to call, by id; and
- supply arguments that a `.strict()` Zod schema has already accepted.

Accepted arguments become **positional query parameters** and nothing else. There
is no code path in the substrate that concatenates caller text into SQL.

Zod is not total on its own, so the substrate does not rely on it alone:
`__proto__`, `constructor` and `prototype` are refused by an own-property scan
**before** the schema runs. Where zod accepts such a key it *strips* it silently,
which would make a call that sent one hash identically to a call that sent
nothing — and rejection has to be total, exactly as it is for
[page context](page-context.md).

Two shapes still slip past zod itself, which is why the scan is kept rather than
retired: a `z.record(...)` drops the key at any depth, and **any** shape drops it
when the key is non-enumerable. What zod does and does not refuse is *measured*
rather than asserted, and the measurements live in one place — the
`NESTED_RESERVED_KEY_CASES` table in
`src/lib/diagnostics/tools/__tests__/registry.test.ts`, which fails loudly when a
dependency upgrade changes an answer. It did exactly that on the zod 4.4.3 → 4.5.4
upgrade (#3313), which is why this page no longer restates a version-stamped
example of its own.

The scan walks **every depth**, arrays included, and not only the top level. A
`filters` record is the natural shape for the first tool pack, so an author adding
a nested or record-shaped argument inherits the refusal rather than having to
remember it.

## What is registered, and what is deliberately not

AID-5 shipped the **substrate** plus exactly one registered tool — a readiness probe
that reads **no relation at all** and returns only whether the connection is
read-only and what query timeout is in force. Its purpose is to prove the plumbing
end to end (the dedicated role connects, the transaction really is `READ ONLY`, the
timeout is set, authorization runs, the audit row is written) without exposing one
row of club data. It is still registered, and still reads nothing.

AID-6A (#2375) has since added the **support pack**: deployment, configuration and
readiness evidence behind `support:view`, and bounded sanitized audit correlation
behind `support:view` **and** the affected domain's own `area:view`. Full reference:
[tool-pack-support.md](tool-pack-support.md).

AID-6C (#2377) has added the **finance and Xero pack**: two bounded record searches
and seven per-record evidence tools behind `finance:view`, a member's Xero contact
linkage behind `finance:view` **and** `membership:view`, and the application's own
authoritative booking-finance calculation behind `finance:view` **and**
`bookings:view`. It reads **stored evidence only** — no tool in it contacts Stripe,
Xero or a bank. Full reference: [tool-pack-finance.md](tool-pack-finance.md).

AID-6B (#2376) has added the **booking and membership pack**. AID-6B permission
split: 7 booking-only, 6 membership-only, 3 combined. The combined entries are a
member's booking summary, authoritative booking block state, and booking
bed-allocation state. `booking_bed_allocation_state` is combined: it requires
`bookings:view` and `membership:view` because its double-bed verdict reads live
membership and partner-link facts for both occupants. The three `server_owned`
entries return the application's own authoritative answers — why a booking is
blocked (`bookings:view` **and** `membership:view`), per-night capacity
(`bookings:view`), and a member's eligibility standing (`membership:view`). **No
entry in it requires `support:view`.** Full reference:
[tool-pack-booking-membership.md](tool-pack-booking-membership.md).

ALP-946 has added **six more to the support pack**: five that name the member an audit
event was recorded against, one per domain, and one that reports whether a booking's
emails were sent. Full reference:
[tool-pack-support.md](tool-pack-support.md#who-an-event-was-recorded-against).

The `SELECT` grant allowlist therefore names **twenty-seven** relations today, and
every one of them is granted **by column, never wholesale**: `public."AuditLog"`
(ten columns), `public."EmailLog"` (eleven), the twelve finance relations AID-6C argues for one at a time, and
the thirteen booking and membership relations AID-6B argues for one at a time — of
which `public."PolicyExceptionReservationNight"` is now the narrowest, at a single
column. `public."Member"` is the one entry two packs share: AID-6C granted `id` and
`xeroContactId` for the Xero contact linkage, and AID-6B **widens** it to
**twenty-four columns in total** — identity and membership lifecycle, plus
`email`, plus **all three** predicate-only phone parts (`phoneCountryCode`,
`phoneAreaCode` and `phoneNumber`) — argued column by column on
the grant itself and in the pack doc. Read the phone parts carefully: `SELECT` on
`phoneNumber` **is** granted, because `member_search`'s mobile arm needs it as a
predicate and a PostgreSQL column privilege covers every reference to a column. What
withholds a member's number is the projection, not the server — no entry in either
pack returns one, and the member summary reports only whether a number is on file.
That is a code-enforced guarantee rather than a server-enforced one, which is
exactly the distinction this page exists to state. Everything else in the schema is unreadable
by the diagnostics role, including `IntegrationCredential` (encrypted provider
secrets, including the Xero OAuth token set since #3454), which stays
permanently out of scope under ADR-007 §1. `XeroToken` is gone, not a second
live secret store. And so is every other column of the
twenty-seven: the grants are by column, so `SELECT "ipAddress" FROM "AuditLog"`,
`SELECT "dateOfBirth" FROM "Member"`, `SELECT "notes" FROM "Booking"`,
`SELECT "to" FROM "EmailLog"` and
`SELECT "payload" FROM "XeroInboundEvent"` are each refused by PostgreSQL itself.

**A presence boolean is not a cheaper grant, and that is the finding from AID-6B
every later pack inherits.** PostgreSQL's column privilege covers *every* reference
to a column, `notes IS NOT NULL` included, so a `hasNotes` flag costs exactly the
same grant as returning the note — which would break the property this allowlist
exists to state. Six presence booleans and one predicate-only grant were dropped
from AID-6B for that reason alone.

## Two evidence sources, one gate chain

A registry entry declares a closed `source` — never an argument, so it cannot move an
invocation onto a different path at call time:

| `source` | Reads | Added by |
| --- | --- | --- |
| `select_only_sql` | one fixed parameterised statement, as the dedicated SELECT-only role | AID-5 |
| `server_owned` | one fixed, first-party, read-only calculation the application already exposes to admins | AID-6A |

The second exists because some questions have an authoritative answer the database
cannot give. Diagnostics readiness combines the module flag, the **encrypted**
dedicated-credential state and the server-verified privilege shape of the diagnostics
role itself: ADR-007 forbids granting that role any access to credential storage, and
the last of the three is a verdict *about* its own connection — which has to stay
reportable in exactly the case where that connection is the blocker. Re-deriving
monthly spend or cron staleness in SQL would likewise be a second definition of
numbers the admin screens already own, and #2375 forbids a calculation that can drift
from the screen an operator trusts.

A `server_owned` entry is **not** a way around the gates. Registry lookup, loop
budget, fresh AND-ed authorization, `.strict()` argument parsing with the
reserved-key scan, the metering breaker, the fixed projection with redaction and
per-field caps, the row/byte ceilings, truncation honesty and the approved-metadata
audit row all apply identically. The only gate it skips is the SELECT-only credential
check, which does not govern it — and skipping that one is required, not merely
permitted, or readiness would become unreportable exactly when it matters most. It
may never be a write, a provider call, or anything that takes a caller-supplied
source: `readEvidence` names a function in this repository's own code, resolved at
review time.

## The twelve gates, in order

`invokeDiagnosticsTool` (`invoke.ts`) is the only entry point. The order is the
contract, and none of the gates can be reached out of order. Every exit returns a
typed result carrying **no rows**.

| # | Gate | Refuses when |
| --- | --- | --- |
| 1 | **Registry** | the id is not a well-formed key, or names no server-owned entry |
| 2 | **Loop budget** | no round is open, or the round/session tool-call allowance is spent |
| 3 | **Authorize** | the caller's freshly re-read matrix lacks `view` on **any** area the tool declares, or their account is locked out |
| 4 | **Arguments** | the entry's `.strict()` schema rejects them, or they carry a reserved key |
| 4a | **Channel** | the entry is a record **search** (`operatorOnly`) and this is neither the operator's own record-picker action nor a request on which they ticked people-search |
| 4b | **Consent** | first, the entry reads about **one named record** and this investigation does not cover that record (`record_not_included`); then, the entry can return a name, an email address or typed text and the operator did not tick personal details (`sensitive_consent_required`). An entry classed `identifiers_only` runs for a covered record with the tick off (ADR-004 §1; owner decision, 18 Dec 2026). An [exempt event-actor read](#the-one-read-that-names-no-record) names no record: it is refused without the tick, or when the tick was made under older wording (both `sensitive_consent_required`), and after three in one question (`event_actor_limit_reached`) |
| 5 | **Metering** | AID-2's metering circuit breaker is open |
| 6 | **Credential** | (`select_only_sql` only) the dedicated role is absent, malformed, carries a connection parameter that would redirect it, is the app's own role, is unverifiable, under-provisioned, or over-privileged (including table-wide SELECT on a column declaration) |
| 7 | **Read** | the entry's parameters do not match the `$n` its SQL references, the statement fails, or the statement timeout cancels it — or, for a `server_owned` entry, its source refuses or misses its deadline |
| 8 | **Project** | the projection returns anything that is not a flat scalar, or too many fields |
| 9 | **Size** | the projected result exceeds the tool's byte ceiling — a **refusal**, never a silent trim |
| 10 | **Audit** | the approved-metadata row cannot be written — the evidence is then discarded |

Three ordering choices are load-bearing:

- **Authorization runs before argument parsing.** Parsing first would let an
  unauthorized caller use the difference between "invalid arguments" and
  "permission denied" as an oracle for a tool's argument shape. It also means an
  unauthorized invocation never opens a database connection.
- **The audit row is written before any evidence is returned.** An unauditable
  evidence retrieval is what ADR-004 exists to prevent, so it is not an outcome
  the substrate offers.
- **The consent gates sit after arguments and before metering.** After, so a
  malformed call is still `invalid_args` and the gate reads arguments a schema has
  accepted; before, so a refused call costs no metering, no credential and no
  database work.

The loop budget is claimed even for a call that is about to be denied — including a
call naming an id that is **not in the registry**, and a call whose consent ledger
belongs to a different question — so a caller cannot probe for free, round after
round. Without that, one provider round of sixty hallucinated ids would write sixty
audit rows with the round budget never engaging; and a loop that reused one ledger
across turns would take that exit on **every** block of every round with the
counters still reading zero.

## Authorization is per invocation, and withholding is not authorization

Every invocation re-reads the caller's effective permission matrix from the
database-joined access roles — never a JWT, never a session snapshot, never a memo
— and requires `view` on **every** area the tool declares (AND, never OR). A role
revoked mid-session takes effect on the very next tool call, and round two of a
multi-tool loop is authorized exactly as strictly as round one. The reader is
AID-4's `readFreshAdminPermissionMatrix`, deliberately reused rather than copied:
one function in the codebase does this, so a second copy cannot drift and quietly
widen access.

`definitions.ts` hides tools the caller cannot use from the model. That is a
**usability** property, so the model does not offer an operator something they will
be refused. It is **not** a security control. An invocation naming a withheld tool
id — because the model hallucinated it, because a request was replayed, or because
a role was revoked between the definition list and the call — is authorized and
denied on its own merits.

The same is true of the consent filtering added in AID-7a (#2785): search entries
are withheld from the model on a request with no people-search tick, and per-record
entries are withheld where the question has no record and no search that could find
one, but gates 4a and 4b refuse the invocation regardless. Those refusals are the
control.

Since ALP-945 the personal-details tick **no longer filters** the list. An entry that
returns names used to be hidden while the box was unticked, so the model never asked,
nothing was refused, and the answer could not say a name had been left out. It is
offered now and refused by gate 4b, and that refusal is what puts "tick personal
details" in the provenance line. The event-actor entries are offered the same way, on
every question, since they need no record. `summariseDiagnosticsWithheld` turns what the filter
did hold back into closed flags — never tool ids — so the line can also say "no record
was chosen" and name the control for it.

## Consent is an investigation, not a single record

ADR-004 §1 requires an explicit per-invocation inclusion before personal fields
reach the model. AID-7a (#2785) implements it as a **server-held ledger, built for
one request and discarded with it** (`src/lib/diagnostics/tools/consent.ts`).

The bound it enforces has **two conditions**, and they govern different populations.
The **record scope** binds every entry that reads about one identified subject —
`booking_audit_history` returns nothing but codes and instants and is bound by it
just as `booking_party_state` is, because "what happened to this booking" is
per-record evidence whatever the row carries. The **personal-details tick** binds
only the entries that can return a name, an email address or typed text. So a
booking's audit history, blockers and money state are readable for a booking in the
investigation without the tick, and the owner's name is not.

### The personal-details class

Owner decision, 18 Dec 2026 (ALP-945): **choosing a record is consent to read its
state**, and the tick is kept only for what identifies a person in words. Every
per-record entry that surfaces personal data declares which it is, in one registry
field, `personalDetail`:

| class | the projection returns | tick needed |
|---|---|---|
| `identifiers_only` | record ids, closed status codes, dates, counts and amounts about an identifiable person; no name, no address, nothing a person typed | no — the record being in the question is enough |
| `names_or_free_text` | a name, an email address, or text somebody typed (a bank reference, a room label) | yes |

One function decides what the class means at the gate, `requiresPersonalDetailsTick`
in `personal-detail.ts`: the executor's gate asks it, the audit row records what that
gate decided, and nothing reads the field directly (`INV-SSOT`). An entry that leaves the class out does
not build, and the function fails closed (tick required) for anything undeclared.

| `identifiers_only` (10) | `names_or_free_text` (12) |
|---|---|
| `booking_block_state`, `booking_capacity_by_night`, `member_eligibility_state`, `booking_finance_state`, `booking_diagnostic_summary`, `booking_linked_state`, `booking_exception_request_state`, `member_subscription_state`, `xero_contact_linkage`, `email_delivery_state` | `booking_party_state`, `booking_bed_allocation_state`, `member_diagnostic_summary`, `member_family_state`, `member_booking_summary`, `payment_diagnostic_summary`, `payment_attempt_ledger`, `system_event_actor`, `booking_event_actor`, `membership_event_actor`, `finance_event_actor`, `lodge_event_actor` |

`registry.test.ts` pins both lists and drives every `identifiers_only` projection with
a row holding a name in every column, so an entry cannot change class while its
projection still hands a name back. **Moving an entry to `identifiers_only` is a
privacy decision**: read its `project` function first.

### The one read that names no record

An audit event is not a record an operator can select, so the ledger cannot answer for
the member it was recorded against. Owner decision, 18 Dec 2026 (ALP-946):
`personalReadExemption: "audit_event_actor"` is the **one** way an entry may surface
personal data while naming no record. It is a closed type with one value, held by the
five event-actor entries, and `registry.test.ts` pins that list.

`isExemptPersonalRead` (`personal-detail.ts`) decides it once, for the definer, the
definition list and gate 4b. The definer accepts it only with
`personalDetail: "names_or_free_text"`, no consent record, no `operatorOnly`, and one
required `eventRef` as the whole input. Gate 4b then requires the personal-details tick
and claims one of three lookups the question has across all five entries
(`claimEventActorLookup` in `session.ts`). The claim comes before the read, so a lookup
that finds nothing still counts. It joins nothing to the ledger.

**The tick counts for these reads only under its current wording.** Naming somebody
outside the selected records is something the operator has to have been told. The browser
sends `consentWordingVersion` with the tick, and `ask/route.ts` grants
`unselectedPersonalReadsGranted` only when it equals
`DIAGNOSTICS_CONSENT_WORDING_VERSION` (`consent-copy.ts`). A tab opened before a change
sends an old version or none: its question is answered and its tick still covers the
selected records, but an event-actor lookup is refused before it spends one of the three.
Change the label or description and `consent.test.ts` fails until somebody updates the
wording it pins. Raise the version with it whenever the new words widen what the tick
allows; the test cannot judge that.

After a successful read, `noteExemptPersonalRead` tells the session how many events were
found and how many named somebody. Those two counts are what the line under the answer
reads; no name or id is kept.

The free-text `consentRecordExemption` is a different thing and opens nothing: an entry
carrying one can never surface personal data.

An entry whose record KIND is itself an argument — `{subject, recordId}`,
`{localModel, localId}` — declares `consentRecordKindByArg`, a map from every value
that argument accepts to a consent kind, or to an explicit `null` for a subject the
ledger cannot hold (a manual refund task, a partner link, a Xero-linked credit
note). The map must be exhaustive over the argument's own declared enum or
`defineDiagnosticsTool` throws, so adding a subject to a schema is a consent decision
somebody has to take rather than one that can be skipped. A `null` subject refuses
with `record_not_included`.

It is not one `{kind, id}` pair, because the tool graph is not. The flagship
question — "why will this booking not confirm?" — crosses record kinds by the
registry's own authored guidance: `booking_block_state`'s scope text says that the
subscription blocker's absence "says nothing about the owner's subscription;
`member_eligibility_state` answers that". A booking-scoped consent refuses that
second call.

Four rules keep the investigation bounded:

1. **Seeded only from what the operator picked.** The ask route re-resolves every
   submitted record id under the operator's own authority first — client-provided
   record values are selectors, not facts — and the ledger refuses anything that is
   not id-shaped.
2. **Extended only by the server, from server-owned projections.** After a
   successful, authorised, audited call, the ledger absorbs the values of the fields
   that entry **declares** in `relatedRecordRefs` — for example
   `booking_block_state`'s `ownerMemberRef`. Never from model text, never from free
   text, never from the client, never from a failed call.
3. **One hop.** Absorption only runs for a call whose own record the operator
   selected. A derived record can be read — that is the point — but not used to
   derive further, so the reachable set is the operator's selections plus their
   direct links, not a walk of the club's membership graph. A record found by search
   (below) is a dead end too: nothing is derived from it.

   **With no tick at all, that one step is readable** (owner decision, 19 Dec 2026).
   An `identifiers_only` read of a chosen record runs without the tick and absorbs
   its declared links, so the state of a booking's owner, payment and linked
   bookings can be read with nothing ticked. Before ALP-945 those reads needed the
   tick. The decision, in full:
   "DECIDED, 19 Dec 2026 (owner, decision pop-up in the Sekreton lane session): "Yes, one step (Recommended)". With no tick at all, the assistant may read the state of records directly linked to the one chosen, one step only (identifiers-only reads). Names, emails and typed text still need the personal-details tick."
   ([pull request #5860](https://github.com/thatskiff33/AlpineClubBookingsNZ/pull/5860#issuecomment-7845491654);
   [ADR-004 §1](decisions/ADR-004-sensitive-context-retention-redaction-audit-metadata.md#what-counts-as-explicit-inclusion-owner-decisions-18-and-19-december-2026)).
4. **One question, never persisted.** Nothing is written to a database, a cookie or
   a session — and, since the #2785 review, that is not left to a caller to
   remember: the ledger binds itself to the first tool session it serves and refuses
   a second. A new submission opens a new session, so a ledger kept across turns
   gets no rows rather than reading records on consent that has since been
   withdrawn. Building a fresh ledger per submission is the only thing that works.

**Record search is separately gated.** The four search entries carry
`operatorOnly: true`. They run as an `operator_action` invocation — which would
render to the operator's browser and send nothing to the provider — or, on the
owner's decision of 11 Aug 2026 (#2378 Q2), as a model tool call on a request where
the operator ticked an explicit **people-search** box.

> **The `operator_action` channel is test-only today (AID-8 F5).** No production
> caller passes it: the only invoker, the answer loop, always uses
> `model_tool_use`, and the operator "record picker" described here and below is not
> built. The channel and its gate-4a bypass exist and are exercised by tests, so if
> an operator-action invoker is ever wired, its authorization and consent must be
> re-verified on that path rather than assumed from those tests. Until then, in
> practice these entries are reached only via a model tool call with the box ticked. That tick is off by default,
is granted per request, is never persisted server-side, and is recorded in the audit
row. The panel holds a ticked box for the conversation and sends it again with each
question ([`ux.md`](ux.md#the-two-ticks-hold-for-the-conversation)).

### A record found by an exact search may join the question

Built from the owner's decision of 18 Dec 2026 (ALP-945), **as the lane read it**.
The owner's recorded answer on search was the free text "GO broader", to a question
whose broader option read "Any exact search result: any result from an exact reference, id or email search joins, up to three, with no further hop". The lane read "GO
broader" as that option, and the option's text set the cap of three, exact modes
only and no further hop. That a searched record lasts for one question is the lane's
choice. So with the search tick on, a hit of an **exact** search mode joins
the ledger with origin `search_joined` and can be read like a chosen record.
`absorbSearchHits` is the only way in, and it holds five bounds:

- **Declared, not inferred.** A search entry names one projected field, one record
  kind and its exact modes in `searchHitRefs`. An entry that declares nothing joins
  nothing.
- **Exact modes only**, written out as an allow-list so a mode added later joins
  nothing until somebody decides it should:

  | search | hits join for | hits never join for |
  |---|---|---|
  | `booking_search` → booking | `booking_id`, `booking_reference` | `owner_member_id`, `lodge_nights` |
  | `member_search` → member | `member_id`, `email_exact` | `name_prefix`, `mobile` |
  | `finance_payment_search` → payment | `payment_id`, `booking_id`, `booking_reference`, `stripe_payment_intent`, `stripe_charge`, `stripe_refund`, `xero_invoice_id`, `xero_invoice_number` | `bank_reference` |
  | `finance_payment_amount_search` | nothing — an amount names every payment of that size | every mode |

  The finance search joins the **payment**, not its booking.
- **Id-shaped values only**, the same shape rule as every other ledger entry.
- **At most 3 per question** (`DIAGNOSTICS_CONSENT_SEARCH_JOIN_MAX`), counted across
  every search in the question. The fourth hit is not joined.
- **No hop, one question.** Nothing linked to a joined record joins with it, and
  it is gone with the request's ledger. A record the operator chose is never demoted
  to `search_joined` when a search also finds it.

- **The source of the identifier is not checked.** An id that a list search or a
  joined record showed can be searched exactly and then joins, inside the same 3. The
  modes above decide which call may add a record; the cap is the bound on how many
  ([ADR-004](decisions/ADR-004-sensitive-context-retention-redaction-audit-metadata.md#what-the-gate-does-not-check)).

Reading a joined record's names still needs the personal-details tick. The two ticks
stay independent in the other direction: an included record does not permit searching.

**What this accepts.** With search on, the assistant — not the operator — chooses
which exactly-searched record to read, and text it read on the way was written by
somebody else. Stored text can therefore steer it to read up to three other records'
state per question, and their names while the personal-details tick is held. The
bounds above, the caller's own areas and inert answer rendering (ADR-008) are what
contain that; the rest is what the owner's "GO broader" accepted, as the lane read it
([ADR-004](decisions/ADR-004-sensitive-context-retention-redaction-audit-metadata.md),
[threat model](threat-model.md)).

## Bounds

Every ceiling lives in `DIAGNOSTICS_TOOL_BOUNDS` (`types.ts`). A registry entry may
be **stricter** than the global ceiling, never looser, and a contract test refuses a
looser one.

| Bound | Value | Enforced by |
| --- | --- | --- |
| Rows per tool | 200 | the executor's own outermost SQL `LIMIT` |
| Result bytes per tool | 32,768 | canonical-JSON byte count, as a refusal |
| Characters per field | 200 | post-redaction cap in the projection |
| Fields per row | 24 | projection contract check |
| `statement_timeout` | 5,000 ms | `SET LOCAL` per transaction **and** on the role |
| `lock_timeout` | 2,000 ms | `SET LOCAL` per transaction |
| `idle_in_transaction_session_timeout` | 10,000 ms | `SET LOCAL` per transaction |
| Client-side query deadline | 10,000 ms | pg's `query_timeout` on the pool |
| Role privilege re-verification | every 60,000 ms | the server is re-asked; the verdict is cached no longer |
| Privilege-probe deadline | 12,000 ms | explicit race, so an unanswered probe refuses rather than hangs |
| Tool calls per provider round | 4 | server-side session counter |
| Tool calls per session | 16 | server-side session counter |
| Provider rounds | AID-2's `DIAGNOSTICS_MAX_TOOL_ROUNDS` | server-side session counter |
| Pool connections | 3 | the dedicated `pg` pool, plus the role's `CONNECTION LIMIT` |
| Rendered evidence block | 8,000 chars | whole rows dropped from the tail, and the rows header states how many of how many it listed |
| Server-owned evidence read | `serverEvidenceTimeoutMs`, derived — see "The read-only seam" | explicit deadline on the **wait**; expiry and refusal both return no rows |

The rendered-block cap is what sets a tool pack's practical row ceiling. When a result
is too wide for the block, the renderer drops **whole** rows from the tail and changes
the rows header to `rows (K of N listed …)`, so the count the model reads always
matches the rows in front of it and a partial row is never presented as a row. That is
the backstop, not the plan: an entry should pick a `rowLimit` that renders whole, so
the model gets the substrate's own honest `truncated` flag over a complete listing.
AID-6A's correlation entries stop at 22 rows and its job-health entry at 18 for that
reason, both **measured** against the entry's own projected shape at realistic field
widths rather than estimated, and measured **with** the entry's own `scope:` line, which
is part of the framing every result carries — a registry contract test renders every entry
at its own row limit and pins that the block never lies about what it listed. A row limit
is therefore a measurement that moves when the framing does: correlation came down from 24
to 22 when a scope line grew. The job-health source orders by severity, so what gets given
up is always the healthy tail.

The clip is reported in **both** channels — the rows header and the machine-readable
`evidence-state` — because a consumer branches on the state. See
`renderToolResultEvidence`, which derives both from the same number; the block's own clip
was invisible to the state at first, so `evidence-state="ok"` could sit above
`rows (16 of 24 listed …)`.

Two ceilings, and the byte one **refuses** rather than trimming. `byteLimit` is checked
against `canonicalStringify` of the projected rows — `JSON.stringify(…, null, 2)`, so
one indented line per field, roughly double what a naive estimate suggests — and a
result over it is discarded whole as `result_too_large`. An entry whose own `rowLimit`
rows exceed its own `byteLimit` is therefore broken, not merely tight, and broken
silently: AID-6A found `background_job_health` in exactly that state, telling operators
to narrow a question that takes no arguments. A registry contract test now serialises
every entry's own projected shape at its own row limit and fails if the ceiling is
unachievable.

A `server_owned` entry gets the executor's outer deadline on the **wait**, and that is
all the substrate can give it: `Promise.race` does not cancel the loser, and nothing propagates
a cancellation into Prisma, so an abandoned read keeps running. A first-party source
that fans out or can be slow must therefore bound its own **work** — its own deadline,
below the executor's, and a batched rather than unbounded fan-out. AID-6A's job-health
source is the worked example.

### The read-only seam, and the five things outside it (AID-7b, #2786)

A `select_only_sql` entry is read-only because PostgreSQL refuses it anything else. A
`server_owned` entry has none of that: it is a first-party calculation running on the
application's **own full-privilege Prisma connection**, where the SELECT-only role is
not involved and a column grant is not the boundary. So "the agent stays read-only" was,
for those entries, a property of the code rather than of the server.

`withBoundedReadOnlyTransaction` (`src/lib/diagnostics/tools/read-only-transaction.ts`)
is what makes it a property of the server. It opens one `REPEATABLE READ`, `READ ONLY`
transaction with a transaction-scoped `statement_timeout`, so a server-owned source that
drifts onto a write path fails at the database with SQLSTATE `25006` — the operator gets
`evidence_unavailable` and nothing is mutated — rather than being caught, or not caught,
in review. `REPEATABLE READ` is explicit because it, and not the transaction, is what
makes the reads share one snapshot. It sets no `lock_timeout`: the SELECT-only executor
does, and adding one here would change when the re-homed entries refuse, so the exposure
is bounded by the statement timeout instead (a slower refusal, never an unbounded wait).

**The four bounds are one derived ladder** (#2804). Say the relation carefully,
because the obvious shorthand is wrong: the wait is not "smaller than" the transaction
timeout, it comes BEFORE it and the two ADD. What must hold is

```
statement < transaction        and        (wait + transaction) < graph < outer race
```

A read can spend the full wait queuing and then still need the full transaction, so a
graph deadline that only cleared the transaction would kill a read for time it spent
waiting for a connection it went on to get.

| bound | value | covers |
|---|---|---|
| pg `connectionTimeoutMillis` | 10 000 ms | **not ours** — the pool's own ceiling, from `pool_timeout` in `DATABASE_URL` |
| `readOnlyMaxWaitMs` | 8 000 ms | waiting for a pool connection |
| `readOnlyTransactionTimeoutMs` | 7 000 ms | the read once it has started |
| `serverEvidenceDeadlineMs` | 20 000 ms | one source's whole evidence graph |
| `serverEvidenceTimeoutMs` | 25 000 ms | the executor's outer race |

Only the wait and the statement timeout are chosen; the lower three are computed from
them in `types.ts`. That is deliberate. The wait was 2 000 ms until an owner decision in
August 2026 said an admin would rather wait for a busy database than be told to try
again — and raising it pushed the database's own worst case past a source deadline that
was a hand-set 10 000 and an outer race that was a hand-set 15 000. Both would have gone
on "passing" while firing *before* the read they exist to back stop. Deriving them means
moving the wait moves everything that depends on it.

**The top row is not ours, and forgetting that is how the first attempt failed.** pg's
`connectionTimeoutMillis` covers time spent QUEUED, not just time spent connecting, so it
caps the wait no matter what Prisma is asked for. A first draft set the wait to 20 000
against that 10 000 ceiling: pg rejected first, with a bare `Error` carrying no code, so
the longer wait never happened *and* the busy classification could never fire — while
every unit test passed, because they hand-build the error. The wait therefore sits
strictly below the pool ceiling, and
`tools/__tests__/pool-acquisition-ladder.test.ts` asserts that against the real shipped
connection strings. Raising it further means raising `pool_timeout`, which is a
whole-application decision: that pool serves member traffic too.

**The statement timeout deliberately did not move.** Waiting longer to *start* is what
was asked for; letting a running query run longer is the half that actually loads the
database.

A read that waits the full 8 s and never gets a connection refuses with
`evidence_database_busy`, not `evidence_unavailable`. The distinction is the point: the
second means the calculation ran and could not answer, so go and look for a fault; the
first means the database is reachable and busy, nothing is broken, and the answer is to
try again shortly. At a two-second wait that was a rare event not worth its own code; at
eight, an admin who waited that long is owed an accurate reason for it. A UI showing
this **must** also show progress while it waits — a 15-second worst case with no feedback
makes an admin reload, and a reload during contention adds another queued reader.

**It does not apply to every entry.** `background_job_health` reads through a shared
Admin → Help & system → System Health helper that takes no transaction client (exemption `cron-runs-own-budget`),
so it never opens the seam and this wait does not govern it; it still refuses on its own
read budget with `evidence_unavailable`.

**Every `server_owned` spec must declare `readOnlySeam`**, and the field is required, so
a new entry cannot compile without answering. It says whether the entry threads its own
reads through the seam, which declared exemptions it reads through, or both.
`defineDiagnosticsTool` then refuses at definition time a declaration that cannot be
true: one that says neither, one naming an id that is not in the table, an empty list, a
repeated id. The registry does not boot rather than booting with a gate that silently
passes.

The exemptions are a closed table in `read-only-seam-exemptions.ts`, each row naming the
module, the symbol and one reviewed sentence of why it structurally cannot run inside
the seam — a readiness verdict that must stay answerable when the application connection
is the fault, its module-flags read (which tolerates a failure of that one query by
reporting the module state as **unknown**, never as *off* — #2803), a read that touches
no database, a
shared admin calculation that accepts no transaction client, and a shared helper that
enforces a deadline of its own. A census test pins the row set exactly, so a sixth is a
decision somebody made in a diff. The claim "every server-owned entry reads through the
seam" is **not** satisfiable, and a contract that overstates itself is worse than one
that names its holes: it teaches the next author that the guarantee already covers the
case they are about to add.

Two further pins back this up. No `server_owned` evidence module names `prisma` at all —
the seam module is the one place the global client is reached — and the pack tests hand
out a transaction client that is a *distinct object holding the same doubles*, with a
recorder that fails if anything touches the global client while the callback is running.
That recorder is the only thing that can see a read which quietly used `prisma` instead
of `tx`, because an argument assertion cannot tell shared doubles apart.

The server-owned deadline sits **above** the privilege-probe deadline on purpose: the
canonical readiness answer includes that probe, so a shorter deadline would turn "the
role could not be reached, and readiness says so" into a timeout that says nothing.

The row cap is applied **in SQL**, as the outermost clause wrapped around the
entry's own statement, so a tool that forgot a `LIMIT` is still bounded by the
database. The executor asks for `rowLimit + 1` rows so it can report truncation
honestly rather than guess at it.

Because the cap is appended as the **next** `$n`, an entry must bind exactly as many
parameters as its SQL references. One short is not an error the database raises: the
row-cap value silently serves as the missing placeholder, so the tool's own predicate
would be evaluated against the row cap and the result projected, hashed and audited as
a clean success. Both a registry contract test and the executor refuse that
mismatch — the executor before it opens a transaction.

The three timeouts stack in a deliberate order: the **server's** own
`statement_timeout` fires first, so a slow read is reported honestly as SQLSTATE
`57014`; the client-side `query_timeout` is the backstop for a connection that can
never reply at all (a black-holed route, a wedged pooler); and the probe deadline is
the backstop for that. Without the client-side layer an unanswered privilege probe
stayed pending — and because the verdict is cached, every later readiness request
joined the same pending promise.

The tool-call session (`session.ts`) is an explicit per-question object, not
ambient state: a module-level counter would either leak between concurrent admins
or reset per process, and both are limits that are not really limits. Limit
overrides are clamped **downwards only** — a caller cannot widen the loop.

## The read itself

Each read runs as the dedicated SELECT-only role, inside an explicit
`BEGIN READ ONLY` transaction, with its own `statement_timeout`, `lock_timeout`,
`idle_in_transaction_session_timeout`, and `search_path` pinned to `public` so a
role- or database-level `search_path` cannot redirect an unqualified relation name.

`READ ONLY` at the transaction level is the database's own refusal of every write,
DDL, and `TEMP` statement (SQLSTATE `25006`), independent of the role's grants — so
**both** layers have to fail before a write is possible. That layering is proven,
not assumed: the real-PostgreSQL suite deliberately over-grants `INSERT` on a
scratch table and shows the read-only transaction refuses the write anyway.

This is the only place in the codebase that connects with the diagnostics
credential, and it deliberately does not go through `@/lib/prisma`. A raw `pg` pool
is what allows the transaction-scoped session settings above; and the application's
Prisma client is bound to `DATABASE_URL`, whose Compose role is a **superuser**.

A PostgreSQL error message can quote the failing statement and its parameter values
verbatim, so the driver's message is **discarded** rather than routed anywhere: the
caller gets a fixed sentence, the audit row gets none of it, and the log and Sentry
get the SQLSTATE plus the server-owned tool id. A statement timeout is logged but
deliberately **not** bridged to Sentry — it is an expected, operator-triggerable
outcome, and one error-level alert per heavy question is the alert-fatigue trap
#1150 rejected.

The connection string itself is refused if it carries a query parameter that would
override what was vetted — `user`, `password`, `host`, `port`, `options`, the three
timeouts, or `replication`. `pg` reads those in preference to the URL's own userinfo
and over the pool's explicit options, so `?user=` would let the driver connect as the
application role while the gate below vetted the dedicated one. The connected role is
then re-checked against the server's own `current_user` as well.

## Every result carries a stable state

Alongside `observedAt`, every result carries a **stable evidence state** from the
shared vocabulary in `src/lib/diagnostics/case/states.ts` (AID-6A, #2375), rendered
into the evidence block as `evidence-state="…"` with its server-owned sentence. The
mapping from the executor's failure reasons is a **total** `Record`, so a new reason
cannot compile until somebody has decided what an operator and the model should be
told.

The states exist because an empty result cannot distinguish four different things,
and a model shown one with no state will confidently narrate whichever is most
plausible:

`not_found` (we looked and there is nothing) · `permission_denied` (the caller was
not permitted, and nothing inferred it from elsewhere) · `record_lookups_unavailable`
(the read-only database role is not ready, so the lookup was not run) ·
`evidence_unavailable` (the source could not be reached). `result_truncated`,
`ambiguous`, `stale`, `indeterminate`, `limit_exceeded`, `actor_blocked`,
`consent_required`, `personal_details_required`, `search_consent_required`,
`unsupported`, `temporarily_unavailable`, `provider_check_required` and `tool_failed`
complete the list.

`consent_required` and `search_consent_required` are AID-7a's (#2785);
`personal_details_required` is ALP-945's. All three are **withheld** evidence, like
`permission_denied` and `actor_blocked`, and are kept separate from those two because
the operator's move is the one thing they can fix themselves — and separate from each
other because the move differs:

| state | from the tool reason | the one control its sentence names |
|---|---|---|
| `consent_required` | `record_not_included` | the record's "Ask diagnostics about" button, or for a member that member's own page |
| `personal_details_required` | `sensitive_consent_required` | the personal-details tick, by its label |
| `search_consent_required` | `operator_action_required` | the search tick, by its label |

`limit_exceeded` covers three reasons: the tool-call allowance is spent
(`call_budget_exhausted`), the result was too large (`result_too_large`), or the question
has used its three event-actor lookups (`event_actor_limit_reached`). None is withheld
consent, and each keeps its own operator sentence.

Before ALP-945 the first two shared `consent_required`, whose sentence had to name
both controls and assert neither cause. Gate 4b now refuses for the record first and
the tick second, so each state has one cause and each sentence names one control. The
labels come from `consent-copy.ts`, the same constants the panel renders. A refused
search must not be reported as `unsupported`: "Diagnostics has no tool that can answer
that" is the opposite of the truth when the tool exists and one tick would run it.

`withheldAreas` is derived from `permission_denied` sources **only**. Its fallback
names a source's own required areas when the source reports no missing ones, and
four withheld states report none — a record refusal, a personal-details refusal, a
search refusal and a locked-out actor. For a blocked account no area unlocks anything
at all, so listing the entry's areas there told the operator to go and be granted four
permissions that change nothing. `summariseDiagnosticCase` reports
`hasConsentWithheld`, `hasPersonalDetailsWithheld` and `hasSearchWithheld` instead,
and each names a control rather than an area.

`provider_check_required` is AID-6C's (#2377), and the executor does not produce it:
it means the stored evidence was retrieved and settling the question needs a **live**
provider check that Diagnostics deliberately cannot make. The finance pack reads only
what the application already wrote down, so a stored `SUCCEEDED` is the last state
recorded and not a live answer from Stripe — and the operator's next move for it
(open the provider's own console) is specific enough that folding it into
`indeterminate` would lose it.

`src/lib/diagnostics/case/` also holds the shared **diagnostic-case** contract every
shipped pack contributes to, so one conversation can combine booking, membership and
finance evidence under whichever areas the administrator holds. Two properties there
are load-bearing: a permission denial is recorded as an *outcome* rather than as a
missing source, and every finding carries a `confidence` so an inference can never be
presented as an authoritative rule result.

## Results are untrusted evidence

A tool result carries no system authority. `render.ts` wraps it in an
untrusted-evidence block that belongs in the **user** turn — never the system role.
Angle brackets are stripped from every untrusted span and the wrapper token is
defused, so a value containing `</diagnostics_tool_result>` cannot close the block
and continue as prompt. The block is deterministic (the observed-at instant comes
from the result, not a clock) and hard-capped.

**The tool-pack path shares the page-context channel's role-label defusal**
(`src/lib/diagnostics/untrusted-text.ts`, #2832). Every database-derived free-text
value — a guest name, a room or bed label, an email address, a payer-typed bank
reference — is folded
by `foldUntrustedText` and passed through `defuseRoleLabels` at BOTH the projection
helper (`personNameOrNull`, `lodgeLabelOrNull`, `emailOrNull`, `untrustedTextOrNull`)
and the
renderer's own `neutralize`, exactly as the page-context renderer does after
#2831. The fold matters because the earlier, narrow control-character class stripped
only `U+0000–U+001F` and DEL and missed the C1 block: `U+0085` (NEL) is not matched
by JavaScript's `\s`, so it survived a plain whitespace collapse and could fake a
new line, and an invisible character in the gap (`assistant<ZWSP>:`) defeated a raw
string match. The projection defends the value where it also reaches the audit
`resultHash`; the renderer defends the channel even for a row a caller assembled
without a projector (AID-7). One honest consequence: the fold's NFKC step widens the
`resultHash` equivalence classes — two distinct underlying values can now normalise
to the same folded form and hash equal — which is consistent with this substrate's
pre-existing normalize-then-hash design and harmless because `resultHash` is an audit
digest, never a key or a comparison. A tree-wide census
(`untrusted-text-projection-census.test.ts`) walks every source file under the tools
tree (recursively, so a nested pack or a `.mts`/`.cts` module cannot escape) and
fails any that reintroduces the narrow control class — in the `\u`, `\x` or `\c`
escape spellings — or flattens untrusted text without invoking the shared fold and
defusal. It is a source-level backstop, not a proof: a control class built from a
computed expression, or a whitespace collapse spelled without `/\s+/`, is invisible
to it, and the model-visible guarantee remains the renderer's `neutralize`.

**Section order is a safety property.** Truncation takes the tail, so the framing,
the tool identity, and the truncation/failure notices are rendered *before* the
rows: a large result can only ever cost rows, never the notice that tells the model
the set is incomplete. The closing delimiter is never cut.

A **failure** renders too. "The tool did not run, and here is why" is the evidence
that stops the model inventing an answer, and it is the only thing that makes a
permission denial visible in the transcript the operator reads.

## Audit: approved metadata only

One `AuditLog` row per invocation, action `ai_diagnostics.tool_invocation`,
category `security`, retention class `sensitive_access` (24 months) — the same
class the platform gives its other admin data-access events. `AuditLog` is reused
rather than given a parallel table because it already has the retention
classification, the expiry/archive pipeline, the admin query surface, and the
archive runbook.

Recorded, exhaustively: tool id, the areas checked, the auth outcome, the failure
reason, a sha256 of the canonical JSON of the **accepted** arguments, a sha256 of
the canonical JSON of the projected rows, row count, byte count, duration, round
index, observed-at, and the six consent fields AID-7a (#2785) added —
`invocationChannel` (`operator_action` / `model_tool_use`), `sensitiveInclusion`
(`not_applicable` / `not_reached` / `granted` / `refused`), `consentRecordKind`,
`consentRecordOrigin` (`operator_selected` / `derived` / `search_joined` / null),
`recordConsentTick` and `peopleSearchTick`. `search_joined` is ALP-945's: one new
value in an existing closed enum, stored in the same JSON metadata — no new column
and no migration.

The consent fields exist because without them a `surfacesPersonalData` read taken
**with** the operator's inclusion was indistinguishable in the durable log from one
taken without it. They add no identifier: the **kind** of record and the **origin**
of the decision are recorded, never the record id — `argsHash` already pins which
record non-reversibly.

Read together, they also keep the three causes of a consent refusal apart, which one
row could not do while the origin was recorded only on the success path (#2785
review). A refusal with **no kind** resolved nothing to check; a **kind with a null
origin** is a real record this investigation does not cover — on a `model_tool_use`
row, the pivot outside the operator's investigation that the ledger exists to catch;
a **kind with a real origin** beside `recordConsentTick: "withheld"` and
`sensitiveInclusion: "refused"` is a record in the investigation, refused only for
the unticked box. Since ALP-945 the same origin and withheld tick beside
`sensitiveInclusion: "granted"` is a **state read of a chosen record with no tick** —
allowed, and visible as such. An origin of `search_joined` says the assistant, not the
operator, brought the record in. Both ticks are recorded on
**every** row, because "was the assistant allowed to read personal details / look
people up during this question" is request-level state that the rows which did not
use it must also answer.

Never recorded: raw arguments, raw results, the operator's question, the model's
answer, provider payloads, credentials, or any identifier beyond the acting admin's
own member id. The metadata object is built field by field on purpose — spreading
the audit object would have been shorter and would let a future field sweep into a
durable row without anyone thinking about ADR-004.

Arguments the schema **refused** are never hashed and never stored: there is no
canonical form of input we declined to understand, and hashing the raw input would
put operator-supplied text into a durable row.

The audit write uses the ordinary application connection. The SELECT-only role
cannot write, by design; ADR-001 §3 already lists metering and audit metadata as
the one permitted write class. Two connections, two capabilities, no overlap.

## Fail-closed reasons

Every reason returns no rows and carries a plain-English operator sentence that
never echoes caller input: `unknown_tool`, `invalid_args`,
`call_budget_exhausted`, `metering_unavailable`, `actor_unresolved`,
`actor_blocked`, `actor_read_failed`, `permission_denied`,
`database_not_configured`, `database_role_unsafe`, `database_grants_missing`, `query_failed`,
`evidence_unavailable`, `evidence_database_busy`, `result_too_large`,
`redaction_failed`,
`audit_unavailable`, `internal_error`, `event_actor_limit_reached`,
`sensitive_consent_required`,
`record_not_included`, `operator_action_required`.

`event_actor_limit_reached` is ALP-946's. The question has already looked up the member
recorded against three audit events, so the fourth lookup did not run; a new question
starts a new count. It is not `call_budget_exhausted`, because other tools still run.

`evidence_database_busy` is AID-7b's follow-up (#2804) and is deliberately NOT
`evidence_unavailable`: that one means the first-party calculation ran and could not
answer, so an operator should go and look for a fault; this one means the application
database was reachable and every connection was simply in use, so nothing is broken and
the answer is to try again shortly. Since the wait for a connection is now several times
longer than it was, an administrator who waited it out is owed the difference. The
current value is in the ladder table above rather than restated here — restating it is
how this very sentence came to say "twenty seconds" after the number became eight.

The last three are AID-7a's (#2785), and ALP-945 gave each ONE cause.
`record_not_included` is the record: the entry names no record this investigation
covers, whether or not it surfaces personal data. It maps to `consent_required`.
`sensitive_consent_required` is the tick: the record is covered, the entry can return
names, emails or typed text, and the personal-details box is off. It maps to
`personal_details_required`. Both stay distinct from `permission_denied` because the
caller may hold every area the entry declares, and reporting either as a permission
denial would send an administrator to a Full Admin for access they already have.
`operator_action_required` maps to `search_consent_required`, pointing at the
people-search tick.

`evidence_unavailable` is AID-6A's, and it stays distinct from `query_failed` because
the operator's next step differs: `query_failed` points at the diagnostics role and a
narrower question, while `evidence_unavailable` means the first-party calculation a
`server_owned` entry reads could not be gathered — usually the application's own
database. Conflating them would send an operator to the wrong credential.

Several distinctions are deliberate. `unknown_tool` and `permission_denied` stay
separate so a misconfigured registry and an authorization anomaly are not the same
audit row. The three actor reasons stay separate for the same reason:
`actor_unresolved` is a stale or forged acting member id, `actor_blocked` is an
account deliberately locked out of the admin surface (deactivated, or under a forced
password change — the same cause page context reports as `actor_blocked`), and
`actor_read_failed` is a database fault. They are held apart by a total map over the
reader's failure codes, so a new code cannot compile until it has been given a reason
of its own. `internal_error` exists because a collaborator that throws where its
contract says it returns a typed refusal is a bug — and losing the audit trail to an
escaping exception would be a worse one.

A fault that happens **after** authorization succeeded is audited as what it was: an
`allowed` call that then failed, with the areas it checked and the hash of the
arguments it accepted intact. A fault before or during authorization is still
recorded as `denied` — nothing had been allowed at that point — but since the #2785
review an `internal_error` row is **never** classified as a security block:
`audit.ts` gives it outcome `failure` at severity `info`, because a defect is not a
permission incident and no admin was blocked by it. Every other `denied` row is a
`blocked` outcome at `important`. The reason and the auth outcome are in the metadata
either way, and the fault itself is reported to Sentry where faults are read.

## Adding a tool

The checklist a reviewer should hold you to:

1. `requiredAreas` names the area(s) that already govern this data in the admin UI,
   at `view`. A cross-area tool lists **every** area (AND). Do **not** add
   `support:view` to a domain tool merely because the feature appears inside AI
   Diagnostics — a Booking Officer investigating a booking needs `bookings:view` and
   nothing more.
2. Choose the `source` deliberately. If the question already has an authoritative
   first-party answer — a rule engine, a health classifier, a money calculation —
   read it as a `server_owned` entry rather than re-deriving it in SQL, and say in the
   entry's own docblock why a `SELECT` could not answer it. Otherwise it is
   `select_only_sql`.
3. `sql` is one statement, no semicolon, schema-qualified, parameterised.
4. `bind` maps parsed arguments to parameters positionally; it never formats SQL, and
   it returns exactly as many parameters as the SQL references (`$1..$N`, no gaps).
   Add the entry's representative arguments to `EXAMPLE_ARGS` in `registry.test.ts` so
   that arity is actually checked. A fixed server-owned value a query needs — a
   category set, for instance — travels as a **bound parameter** closed over by
   `bind`, not formatted into the statement.
5. `project` returns **only** allowlisted columns, as flat scalars, and the **same**
   field set for every row. A `Date` is not a flat scalar: a SQL entry formats its
   timestamps as text in SQL, and a server-owned one calls `.toISOString()`.
6. Add the relation's grant to `SELECT_GRANTS` in `provision-role.ts` in the **same**
   pull request — never a blanket `ALL TABLES IN SCHEMA` grant; the deploy that ships
   it re-provisions the role. Grant **columns**, not the relation, unless
   every column of it is appropriate diagnostics evidence; the runtime self-check
   verifies the granted columns against the allowlist, so a grant that widens to the
   whole table refuses every record lookup, fail closed.
7. `surfacesPersonalData` is true if any projected field identifies a person. Since
   AID-7a (#2785) that flag is **enforced**, not merely declared. A per-record entry
   that sets it must also declare `personalDetail`
   ([the class](#the-personal-details-class)): `names_or_free_text` keeps the
   personal-details tick, `identifiers_only` lets a chosen record be read without it.
   Leaving it out does not build. Choose `identifiers_only` only after reading the
   projection field by field, and add the entry to the census in `registry.test.ts`.
   A **search** entry whose exact modes should let a hit join the question declares
   `searchHitRefs` and lists those modes; the census there must account for every
   mode as joining or never-joining. The event-actor entries are the closed exception to
   naming a record; `consentRecordExemption` never allows a personal read
   ([why](#the-one-read-that-names-no-record)). Separately —
   and whatever that flag says — an entry that reads **one named record** must say
   which: `consentRecordKind` + `consentRecordArgKey`, or `consentRecordKindByArg` +
   `consentRecordArgKey` when the kind is itself an argument, or `operatorOnly: true`
   if it is a record **search**. `defineDiagnosticsTool` throws at definition time on
   a personal-data entry that declares neither, on a half declaration, on both kinds
   at once, and on a kind map that does not cover its argument's enum — the registry
   does not build. Declare `relatedRecordRefs` for any projected field that carries a
   directly linked record's own id, and only for those: that is what the
   investigation's consent ledger is allowed to follow, and only an entry that
   declares `surfacesPersonalData` may declare them at all.

   **This is not a checklist item you can forget.** Since the #2785 delta review the
   definer reads the rule off the ARGUMENT SCHEMA: an entry with a **required**
   argument that accepts an exact identifier and refuses free text is an entry asked
   about one identified thing, and it must name its record, declare itself a search,
   or carry a `consentRecordExemption` — a reviewed sentence saying why what it names
   is not a record an operator could ever have included. Anything else throws at
   module-body time. The detector is the schema probe rather than a `*Id` name
   convention, so `eventRef` or `subjectKey` cannot slip past it, and an OPTIONAL
   identifier does not trip it (the correlation entries read a window of events and
   filter inside it). There is exactly one `consentRecordExemption` in the tree — the finance webhook
   timeline, keyed on a provider event reference — and `registry.test.ts` pins both
   that population and, by a second and independent probe over `inputSchema.required`,
   that every per-record entry in the shipped registry answers the question.
8. Know which projected values are **server-defined codes** and which are not. A
   column whose value originates in a request — a header, a name, a note — is
   attacker-chosen text, and the projection re-validates it against a known shape and
   substitutes a stable code when it does not conform, rather than shipping it. The
   renderer's neutralising is the second layer, not the first. AID-6A's `requestId` is
   the worked example: it is verbatim `x-request-id` header text, which any signed-in
   member can write.
9. Declare an `evidenceScope` whenever the entry's filter is **narrower than the
   question an operator will ask it**. An empty result otherwise carries the state
   `not_found` — "there is no evidence of this to report" — which is a claim about the
   whole domain rather than about the slice the entry read. The scope sentence is
   server-owned, comes from the registry, and renders above the rows.

   **The scope COMPETES WITH THE ROWS for the block's 8,000 characters**, so it is
   the wrong home for anything identical on every result. AID-6B put a
   3,101-character code catalogue in one entry's scope and the empty block came to
   7,545 of 8,000 — not enough room for the entry's own single row, so the renderer
   dropped the evidence under a header still claiming one row. Static text belongs
   in the `description`, which reaches the model once with the tool definition and
   stays in context; the scope carries what has to be adjacent to *these* rows. The
   "stays honest about its rows" contract in `registry.test.ts` is what catches the
   mistake.
10. Measure `rowLimit` and `byteLimit`; do not estimate them. Add the entry's widest
    realistic **raw row** to `EXAMPLE_RAW_ROWS` in `registry.test.ts`, which then
    serialises `rowLimit` rows of your own projected shape and fails if your
    `byteLimit` is unachievable, and renders them and fails if the block would
    misreport what it listed. Both contracts are census-style: a new entry with no row
    fails loudly.
11. A `server_owned` source bounds its own **work**, not just the executor's wait: a
    deadline below the executor's, and a batched fan-out. A deadline **refuses**; it
    never returns a partial set that a classifier would read as a real absence.
12. A `server_owned` entry reads through the **seam** and says so. Wrap its reads in
    `withBoundedReadOnlyTransaction`, pass the `tx` client to every collaborator, and
    declare `readOnlySeam` — `{ threadsOwnReads: true }`, or the exemption ids it
    relies on, or both. Naming an id that is not in `READ_ONLY_SEAM_EXEMPTIONS` fails
    at definition time; needing a new one means adding a reviewed row with its reason,
    and the census test that pins the row set will make you argue for it in the diff.
    Do not reach `prisma` from an evidence module — a source pin refuses it.
13. Document the entry in its pack's doc: what it answers, which permission, which
    columns it reads and why, and what it deliberately never returns.

Secret-bearing relations (credentials, tokens, password/2FA, sessions) and raw
provider-payload stores are permanently out of scope (ADR-007 §1).

`registry.test.ts` refuses an entry whose SQL contains a mutation, DDL,
file-reading function, locking clause, `SET`, or a semicolon. That is a
**review-time** guard, not a runtime sanitiser: the runtime guarantee is that the
SQL is server-owned and the role cannot write.

## Proof

Mocks cannot establish any of ADR-007's claims — they are claims about
PostgreSQL's own behaviour. `src/lib/__tests__/ai-diagnostics-select-only-role.realdb.test.ts`
provisions the role by running the **shipped** statements from `provision-role.ts`
against a real PostgreSQL, connects as that role, and proves:

- the role is a non-superuser with no DDL, replication, or RLS-bypass attribute,
  and no membership in **any** role — tested with `pg_has_role(…, 'MEMBER')`, because
  the role is `NOINHERIT` and the `'USAGE'` predicate reports a hand-granted
  membership as absent;
- it can read nothing on the migrated schema outside the declared allowlist, and on
  a column-granted relation it can read **only** the declared columns — every other
  column, and `SELECT *`, are refused with `42501`. **All twenty-seven allowlisted
  relations are column-granted**, not one of them: the sentence used to say "the one
  column-granted relation" from the release when `AuditLog` was the only entry, and
  wholesale grants have not existed here since. Although PUBLIC leaves the role able
  to EXECUTE the schema's routines, none of them is `SECURITY DEFINER`;
- re-provisioning **revokes** a hand-widened column grant, so an allowlist entry can
  be narrowed in a later release and not merely widened;
- the self-check refuses the role when a column grant widens to the whole relation —
  both where extra columns make the undeclared-column count non-zero and on
  `FamilyGroupMember`, whose explicit declaration currently names every column and
  therefore needs the separate table-wide-select gate;
- it can execute no overload of `pg_read_file`, `pg_read_binary_file`, `pg_ls_dir`,
  `pg_stat_file`, `lo_import` or `lo_export`;
- `INSERT`, `UPDATE`, `DELETE`, and `TRUNCATE` fail with insufficient privilege
  (`42501`) even with the read-only default switched off, so the assertion proves
  the **grant** layer specifically;
- `CREATE TABLE`, `CREATE TEMP TABLE`, `CREATE SCHEMA`, `CREATE INDEX`,
  `ALTER TABLE`, `DROP TABLE`, `CREATE FUNCTION`, `CREATE ROLE`, and
  `ALTER ROLE … SUPERUSER` all fail with `42501`;
- the encrypted credential store and every un-granted table are unreadable, a
  table created after provisioning is unreadable, and the role cannot grant itself
  access;
- re-running the provisioning statements **revokes** a hand-added grant and a
  hand-added role membership, and is otherwise idempotent;
- a granted `INSERT` is still refused inside the read-only transaction (`25006`)
  and from the role's own default;
- the runtime self-check accepts the provisioned role and **refuses a real
  superuser credential**;
- it also refuses that same role the moment it drifts: a hand-granted
  `pg_read_all_data` membership (proven reachable with one `SET ROLE`), a membership in
  an **ordinary** application role or in a superuser role — neither of which any other
  column of the self-check can see, both proven reachable with one `SET ROLE`, and both
  stripped by re-provisioning — a write grant on any relation, a readable relation the
  allowlist does not declare, EXECUTE on a non-default `pg_read_file` overload, or a
  `SECURITY DEFINER` routine in `public` that re-provisioning cannot revoke;
- a verdict that has aged out is re-read from the server, so a role escalated while
  the process is running stops being accepted;
- the executor's SQL row cap holds whatever the query would have returned, a long
  query is cancelled at the statement timeout (`57014`), and an entry that binds one
  parameter short is refused — with the same statement shown returning rows, and the
  wrong ones, when the guard is not there;
- **every registered `select_only_sql` entry actually runs** as that role, with the
  parameters its own `bind` produced, against the migrated schema — the only place a
  column the allowlist does not grant, a mis-numbered `$n`, an unparseable statement
  or a driver value the projection cannot handle can be caught before an operator
  asks the question that reaches the tool;
- a **real audit row** carrying an IP address, a user agent, a description, free
  text, JSON metadata and three member references is correlated end to end, and none
  of those values reaches the projected evidence — the role holds no privilege on
  those columns, so both layers are proven at once.

The suite is opt-in (`RUN_CONCURRENCY_RACE_TESTS=1` plus a loopback-only,
high-port, dedicated-name database) and `describe.skip`s itself otherwise, so it
never touches a developer's database. Because a skipped suite is a silent no-op,
`race-protocol-ci-job.test.ts` holds it on the required real-PostgreSQL shard
list, and a shard fails if the suite is skipped — the proof cannot be unplugged
without a test failing.

## Related

- [Support tool pack (AID-6A)](tool-pack-support.md) — the registered
  deployment/configuration/readiness and audit-correlation tools, their permissions,
  their projections, and the one table grant they argue for.
- [Finance and Xero tool pack (AID-6C)](tool-pack-finance.md) — bounded record
  selection, per-record payment/refund/webhook/Xero evidence, the authoritative
  booking-finance calculation, the twelve relation grants, and the questions this
  platform stores no evidence for.
- [Booking and membership tool pack (AID-6B)](tool-pack-booking-membership.md) —
  bounded booking and member selection, per-record party/bed/exception/subscription/
  family evidence, the authoritative block-state, capacity and eligibility
  calculations, the thirteen further relation grants plus the widened `Member`, the
  presence-boolean finding, and the questions this schema cannot answer.
- [Deployment and operator guide](deployment.md) — provisioning the role, rotating
  the password, and what readiness reports.
- [Page context](page-context.md) — the other evidence channel (AID-4).
- [Knowledge bundle](../diagnostics/KNOWLEDGE_BUNDLE.md) — the deployed-code
  evidence channel (AID-3).
- [Hub and ADR index](README.md).
