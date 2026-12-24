# AI Diagnostics — the operator surface

What an administrator actually sees, touches and is told. The hub
([`README.md`](README.md)) holds the architecture, the permission model and the
owner decisions; this document holds the screens.

**One home per statement.** Where a rule is a security decision it is stated in the
hub and only pointed at here. Where it is something a person sees, it is stated here
and only pointed at from the hub.

Delivered by AID-7 (#2378). ADR-008 governs how an answer is rendered
([`decisions/ADR-008-answer-output-channel-inert-render-csp.md`](decisions/ADR-008-answer-output-channel-inert-render-csp.md)).

---

## The two surfaces

| surface | owns | why |
|---|---|---|
| `/admin/system/ai-diagnostics` (**Admin → Help & system → AI Diagnostics**) | setup and status — readiness, the key, the monthly budget | it is where you go when it is *not working* |
| the **Help** bubble, on any admin screen | the conversation — asking, consent, evidence, provenance | it is where you are when you have a *question* |

That split is owner decision D8, and it is load-bearing rather than cosmetic: the
consent ticks, the evidence display and the transcript hardening are built and
reviewed in ONE place instead of two that drift. It is also why the bubble shows no
readiness detail of its own — a second readiness surface is exactly the drift D8 rules
out, so a deployment that is not ready says so through the server's own refusal copy,
which points at the page.

## Setting it up, in order

The volunteer-facing walk-through is [Turning on AI Diagnostics](../guides/ai-diagnostics.md):
the Modules tick (and the "I understand…" tick), then the setup page's status, the
Anthropic API key card and the Monthly budget, each with what you should see, plus
troubleshooting keyed to the on-screen wording. The order is fixed by the screens: the
setup page is Not Found while the module is off, so the module goes first. The
wording quoted in that guide is the code's own, and
`src/lib/__tests__/ai-diagnostics-guide-wording.test.ts` fails when the two drift.

## Switching it on: where your data goes

The AI Diagnostics card on Admin → Club settings → Modules states, before it can be switched on,
that each question sends excerpts to Anthropic, which may process them outside New Zealand,
what those excerpts are, and that retention is arranged between the club and
Anthropic on the club's own account. Ticking the module adds a second tick — "I
understand…" — and Save stays disabled, with a one-line hint, until it is ticked.
Unticking the module clears it. The tick appears only for a save that switches
Diagnostics on: switching it off, or saving other modules while it is already on,
asks for nothing. The AI Diagnostics page repeats the statement, without the tick,
under "Where your data goes". See the
[deployment guide](deployment.md#provider-disclosure-and-retention).

## The route in, from a standing start

1. An admin opens any admin screen, or the finance area (`/finance`). If their role
   and the module both allow it, the Help bubble carries a third tab,
   **Diagnostics**, beside Ask and Page guide.
2. On the **bookings**, **booking requests**, **waitlist**, **payments** and
   **refunds and credits** lists, each row carries a stethoscope. Pressing it makes that row the subject and opens
   the bubble on
   Diagnostics. On `/admin/members/[id]` the address already names the record, so no
   control is needed.
3. The panel shows **Asking about:** and the record. With no tick, the assistant
   reads that record's state and, one step only, the state of records directly
   linked to it. Names, email addresses and typed text need the personal-details
   tick.
4. They tick either, both or neither consent box, type a question, and send. A
   ticked box stays on for the conversation and shows as a badge.
5. The answer arrives with a one-line provenance summary under it, which expands.
   If something was held back, that line names the control that would allow it.

What travels with a question is the **pathname**, the operator's chosen **record id**
(a selector the server re-resolves; the kind always comes from the route the server
matches), the replayed transcript, and the two ticks. A held tick is sent again with
every question, because the server grants it per request and keeps nothing.

### The question also carries what the page is filtered to (#2816)

The channel is the page's own **applied** state, not the address bar (owner decision,
13 Aug 2026). Each wired list publishes the filters that actually reached its query —
post-parse, defaults included — and a page that publishes nothing falls back to the
bubble reading the query string at ask time. The mechanism, and the four pages wired
so far, are in [`page-context.md`](page-context.md#where-the-view-state-comes-from);
the route then keeps only what the matched registry row's allowlists permit and drops
the rest silently, because one stray pagination key must never cost the whole context.

The address bar was rejected as the channel because on these pages it is routinely
not what the operator is looking at. Payments defaults its activity window to the last
three club-timezone months in **React state**: a bare `/admin/payments` is already
filtered by a window nothing in the address named, and the page's own URL sync effect
only writes it there afterwards — and that window is the single most common reason a
payment an operator expects is not on screen. The bookings parse is total, so one
malformed date drops **every** filter while the URL still displays them all. And a
page whose load failed publishes that failure, where the address cannot express it at
all: it still shows the filters, on a screen with no list behind them.

**The operator is told, beside the input, that this happens.** The disclosure sits in
the Diagnostics panel above the question box rather than in a document, because that is
where the sending happens:

> The filters and search on this page — including anything you have typed into a search
> box — travel with your question, so Diagnostics can see the list you are looking at.
> The boxes above do not affect that.

Its last sentence is the load-bearing one. **A typed search term travels ungated by
either consent tick** (owner decision, 13 Aug 2026): the ticks govern reading a
record's personal details and searching for people, not the filter state of the screen,
and a control sitting directly above something it does not govern would be read as
governing it.

## The Diagnostics tab

A third tab beside Ask and Page guide, present only for an administrator the layout
granted it — the prop's PRESENCE is the permission and `moduleEnabled` is the module
flag. Its conversation object is separate from page help's, deliberately: one shared
transcript would send page-help turns to the diagnostics model and diagnostics
answers, which carry evidence about real people, to the page-help endpoint.

The panel is **resizable** (comfortable / tall / full screen, plus a drag handle),
because 24rem is tight for an answer carrying several blocker codes and its
provenance. The resize is keyboard-operable, not drag-only, and the choice is
remembered per browser.

The Diagnostics tab is **exempt from the route-change tab reset**. Page guide is
page-specific and genuinely stale after a navigation; an open investigation is not.

### Choosing a record is the consent to read its state

Owner decision, 18 Dec 2026 (ALP-945), relaxing D9. A record the operator chose — a
row's stethoscope, or being on a member's own page — may have its **state** read with
no tick: statuses, dates, amounts, counts and record ids. The panel shows the choice
for as long as it holds one:

> **Asking about:** the booking for … from 12 Jan — [Clear]

The words are the row's own accessible name and never leave the browser; the request
still carries the id alone. **Clear** drops a chosen row, so the next question is
about the page. A record the ADDRESS names (`/admin/members/[id]`) reads "the member
on this page" and has **no Clear** (owner's answer): the way to stop asking about that
member is to leave their page.

**With no tick at all, the same holds one step out** (owner decision, 19 Dec 2026):
the assistant may read the state of records directly linked to the chosen one — a
booking's owner's eligibility, subscription and Xero contact link, its payment, its
parent or linked bookings — and nothing beyond that step. Names, email addresses and
typed text still need the personal-details tick. The chip's hint says this in a
sentence, and the decision is quoted in
[ADR-004 §1](decisions/ADR-004-sensitive-context-retention-redaction-audit-metadata.md#what-counts-as-explicit-inclusion-owner-decisions-18-and-19-december-2026).

Which tools count as state-only is decided in one place, the registry's
`personalDetail` class ([`tools.md`](tools.md#the-personal-details-class)).

### The two ticks hold for the CONVERSATION

Both start unticked. One includes **names, email addresses and typed text** for the
records in the question; one lets the assistant search for people and records. Until
18 Dec 2026 both reset after every send (D9). The owner removed that: a ticked box
now stays on until the operator clears it.

- A ticked box is **replaced by a badge** — "Personal details: on for this
  conversation", "Search: on for this conversation" — with its own **Clear**. Clear
  turns it back into an unticked box. A permission that outlives the question it was
  given for is therefore never out of sight.
- **Start again clears both**, with the conversation. It is live as soon as there is
  a turn or a held tick.
- **Changing page or record does not clear a tick.** A held personal-details tick
  covers a record chosen three questions later, and a record the assistant found by
  search. The tick's own description says so before the operator ticks it.
- **The personal-details tick also names people outside the question's records**
  (ALP-946): the member recorded against up to three audit events a question. They may
  be the person the event was about rather than the person who acted. The tick's
  description says both. A tab opened before the description said it sends no wording
  version, or an old one, so its tick does not cover them.
- A tick survives a refused or failed question too. D9 reset there so a permission was
  not reused silently; it is now reused in the open, behind its badge.
- A reload loses the conversation and both ticks: they live in tab memory only. The
  server still grants per request and stores nothing.

The labels, descriptions and badges are the server's own words, imported from
`src/lib/diagnostics/consent-copy.ts` rather than retyped, because a checkbox whose
label disagrees with the server's behaviour is worse than no checkbox. The provenance
line quotes the same constants.

### With search on, the assistant chooses which searched record to read

A record the assistant finds by an **exact** search — a booking reference or id, a
member id or exact email address, a payment id or provider reference — joins the
question and can then be read like a chosen record. A payment search by a booking's
id or reference joins the payment, not the booking. At most **3** join one question,
and each joins for that question only. The owner's answer on search was "GO
broader"; the cap, the exact modes and the one-question lifetime are the lane's
reading and choice
([ADR-004 §1](decisions/ADR-004-sensitive-context-retention-redaction-audit-metadata.md#what-counts-as-explicit-inclusion-owner-decisions-18-and-19-december-2026)).

Hits from a name, mobile, owner, lodge-night, bank-reference or amount search do
not join, and nothing linked to a found record joins with it. Neither rule puts a
record out of reach: the assistant can search exactly for an id that a list or a
found record showed it, and that record then joins as one of the 3. The number is
the bound
([ADR-004](decisions/ADR-004-sensitive-context-retention-redaction-audit-metadata.md#what-the-gate-does-not-check)),
and the search tick's description says so.

### When something was held back, the answer names the control

The collapsed provenance line says which ONE control would have allowed a read, using
the control's own label:

| what happened | the line says |
|---|---|
| names, emails or typed text were refused | tick "Include personal details: names, email addresses and typed text" |
| the member recorded against an audit event was refused, and that box was already ticked | this page was opened before the wording beside the box changed: open it again in a new tab and tick it there |
| a record outside the question was refused | choose it with the small stethoscope icon (its "Ask diagnostics about" button); on a page with no such icon, ask from a list that has one. Either way it adds that a member has no button and is asked about from that member's own page |
| a search was refused | tick "Let the assistant search for people and records" |
| no record was chosen, so per-record tools were not offered | choose one with the small stethoscope icon, or tick search — whichever of the two applies on that page and for that operator |
| the operator's areas reach no diagnostics data tool | ask a Full Admin; it never suggests a tick that could not help |
| the deployed code could not be consulted (no knowledge bundle, or one that failed verification) | "the deployed code could not be consulted, so nothing in this answer comes from it". The headline stops saying the answer is based on the deployed code, and a bundle that failed verification (as opposed to never having been provisioned) is also reported to operators by reason code |
| records joined through search | "N records found by search joined this question" |
| a lookup gave the assistant the name of the member recorded against an audit event | "the assistant was given the name of the member recorded against 1 audit event" ("the assistant was given the names of the members recorded against N audit events"). It counts events, not lookups, never says who, and does not say the answer used the name |

**An event lookup needs no record, so the no-record sentence makes an exception for it.**
Once one returns an event, the sentence says no record's data was read "beyond audit
events", whether or not the event named anybody. It gives no number, because other tools
list audit events too.

The no-record sentence and the two counts are information, not a failure: none of them
marks the line as carrying a caveat.

## Failure states

#2378 requires these to be first-class UX rather than a generic "AI failed". Each row
says where the state is produced and what the operator is told to do next.

| # | state | where it comes from | what the operator gets |
|---|---|---|---|
| 1 | module disabled | route gate 3 + the bubble's own module-off panel | "AI Diagnostics is switched off", link to the Modules page. The route's 404 is byte-identical to the feature gate's |
| 2 | configuration incomplete | route gate 9 (dedicated credential) | `not_configured` for a caller with `support:view` — a Full Admin adds the key on the AI Diagnostics page's Anthropic API key card, and the refusal carries a link straight to that card. The status page's matching item shows its "Go to the API key" link to every reader on purpose: the card shows the key's state and says a Full Admin is needed, so a reader who can't save a key still sees why. Only the budget item's link is hidden from readers without edit access, because the budget form is the control they would land on. Anyone else gets the coarse `not_ready`, because the stored-credential state is itself support-only detail |
| 3 | coarse readiness blocked | route gate 8 | `not_ready` — open the page to see what is needed; asks for a Full Admin to finish the setup (the key is theirs alone to save), with a link to the page |
| 4 | detailed readiness permission denied | `readinessForAdmin` | the coarse tier plus "who can resolve this" — never a blocker list with fields blanked |
| 5 | missing / under-provisioned database evidence | evidence state `record_lookups_unavailable` | the one sentence for why record lookups are unavailable, and that the next deploy repairs the read-only database role. The question is still answered from everything else |
| 6 | budget exhausted / reservation refused | `reserveDiagnosticsBudget` | `budget_exhausted`, with a link to the budget section of the AI Diagnostics page, and the input disables for the rest of the session |
| 7 | rate limit | route gate 2, before the body is read | wait a minute or two. The per-admin limiter's 429 gets the client's own copy of that sentence (a 429 carries no diagnostics body); the global backstop's `rate_limited` is server copy. Never "check your connection" |
| 8 | tool-loop limit | the loop's round ceiling | `round_limit_reached` — ask about one booking, member or payment at a time |
| 9 | circuit breaker | route gate 6 (metering) | `metering_unavailable` — it cannot record what it spends, so it will not spend |
| 10 | tool timeout | evidence state `temporarily_unavailable` | trying again shortly is reasonable |
| 11 | bounded result / partial evidence | evidence state `result_truncated` | `hasPartialEvidence` on the collapsed line: only part of a longer result |
| 12 | stale page context | the bubble's moved-screen notice (+ `hasStaleEvidence`, which the loop keeps wired but nothing produces — each question gathers its own evidence, so a retrieval is never itself stale) | the LAST question was asked from another screen; answers from here on are about this one |
| 13 | record not found vs not authorised | evidence states `not_found` and `permission_denied`, kept separate | a denial names the missing AREA; an empty result says nothing matched. Neither is inferred from a source the caller does happen to hold |
| 14 | people search not enabled | evidence state `search_consent_required` | `hasSearchWithheld` — names the search tick by its label |
| 15 | record not part of the question | evidence state `consent_required` (tool reason `record_not_included`) | `hasConsentWithheld` — choose the record with its stethoscope button, or for a member ask from that member's own page. The tick has no say here |
| 15a | personal details not ticked | evidence state `personal_details_required` (tool reason `sensitive_consent_required`) | `hasPersonalDetailsWithheld` — names, emails and typed text were not read. The record was in the question, or it was an audit event's recorded member, which is never a record in it. Names the personal-details tick by its label. A box ticked in a tab older than its current wording is refused the recorded member in the same way, and the line then says to open the page again in a new tab |
| 15b | a fourth audit event's recorded member asked for in one question | evidence state `limit_exceeded` (tool reason `event_actor_limit_reached`) | the collapsed line says some evidence could not be gathered. The model is given the reason's own sentence, which says three is the most and to ask about the others in a new question |
| 16 | runtime evidence unavailable, deployed evidence available | evidence state `evidence_unavailable` beside `ok` sources | the answer still lands, with the gap named in the collapsed line |
| 17 | session expired / access changed mid-conversation | the client, on a 401/403 | "your session no longer allows this — sign in again". Never rendered as a network fault |
| 18 | transport failure | the client, when no response arrives at all | "check your connection" — the one state where that sentence is true |
| 19 | stored provider evidence (#2815) | the answer loop folds `provider_check_required` onto an otherwise-clean read from a tool carrying the stored-provider disclosure (the finance pack, plus the two membership tools whose subscription fields mirror a Xero invoice); the collapsed caveat itself keys on the TOOL, so truncated and empty reads carry it too | `hasProviderCheckRequired` on the collapsed line: "provider state here is what the platform last recorded, not a live answer — confirm against Stripe or Xero's own console before acting on it". The evidence still counts as READ — the state qualifies its liveness, not its retrieval |
| 20 | the provider rejected the stored API key | the answer loop, on the provider's auth error (reported once, as `diagnostics-answer-auth`) | a **Full Admin** gets `provider_key_rejected` — "Anthropic rejected the API key saved for Diagnostics… it may be wrong, or it may have been revoked" — with a link straight to the key card, where they save a working one. **Everyone else** gets the generic `provider_unavailable`: the route narrows the reason, because the key is a deployment credential and only a Full Admin can replace it, so naming its state to anyone else tells them something they cannot act on. Holding `support:edit` is not enough |
| 21 | the asker's admin permissions could not be read | route gate 7, `readFreshAdminPermissionMatrix` failing | `permissions_unreadable` — "try again shortly; nothing was sent to the assistant and nothing was spent". Its own reason because it is not the provider's fault: it used to be reported as `provider_unavailable` ("the assistant could not be reached"), which sent operators to check a provider and a key that were never asked |
| 22 | the page gives no context | the panel, when the matcher finds no registered row for the pathname (the finance dashboard, any page the registry does not list) | a note, "AI Diagnostics cannot see this page", saying it does not know what the page is showing and to ask from a page it covers. It is a note and not a refusal: the box still takes a question. It reads the same matcher the ask route runs, so it cannot disagree with the evidence |

Two properties hold across the whole table:

- **Every blocked REASON has server-owned copy**, as a total record, so a new reason
  cannot ship without an operator sentence, and the UI renders it verbatim. The
  client owns exactly the sentences no server copy can exist for — the 429 (no
  diagnostics body), the 401/403, and the transport failure.
- **None of them invites a reload** (#2804). A reload during database contention adds
  another queued reader and makes the cause worse — and the conversation lives only
  in the browser, so a reload also costs the whole investigation. "Try again
  shortly" is a deliberate, different instruction from "refresh the page". A census
  (`answer/__tests__/contract.test.ts`) walks every entry of the blocked-copy table
  and the client's own sentences and fails any that invites one.

A census test iterates `DIAGNOSTICS_EVIDENCE_STATES` itself and requires every state to
be placed deliberately on one side of "does this raise a caveat". It is fail-closed:
the allowlist is the states that may pass WITHOUT one, so a new state added
next year lands on the caveat side and fails until somebody decides.

## The "still working" state

A diagnostics read may wait around fifteen seconds for a busy database (#2804), and
that was accepted only on condition the wait never reaches a screen without a progress
state. It appears after four seconds, well before the worst case, as `role="status"`
with `aria-live="polite"`; the elapsed counter is `aria-hidden` so a screen reader
hears the sentence once rather than a new number every second.

## Choosing what the question is about

The stethoscope on a row sends an **id and nothing else** — not the kind, not a field,
not the label beside it. Why that is the shape, and why a picker inside the panel was
rejected, is a security argument and lives in the hub under
[Naming the record](README.md#naming-the-record-owner-decision-d11).

What an operator needs to know about it:

- Pressing it on a second row simply moves the subject to that row, and the
  "Asking about" line follows. A held tick stays held.
- **Clear** beside "Asking about" drops the row without leaving the page.
- Pressing the same row again reopens the panel if it was closed.
- **Navigating away drops the subject**, while the conversation stays. The next
  question is about the screen in front of them. This is deliberate: the server works
  out what KIND of record you mean from the page you are on, so a booking carried onto
  the payments list could only ever ask about a payment that does not exist.
- A refund appeal on Refunds & Credits carries one too (ALP-947); it chooses the
  appeal's **booking**. Subscriptions and Xero Sync are registered but take no record,
  so they have no stethoscope ([why](page-context.md#the-route-registry)).
- The approvals queue (a tab of `/admin/booking-requests`) carries the stethoscope
  too — #2812 closed what used to be a documented gap here, retargeting its dead
  registry row (which named a redirect-only address) at the real page.

## Accessibility

The evidence-heavy conversation has to be usable without a mouse or a large screen,
which #2378 sets as a requirement rather than a nicety.

| behaviour | how |
|---|---|
| keyboard only | every control is a real `button`, `input` or `textarea`; the panel resize is keyboard-operable through the preset cycle, with drag as an addition rather than the only way |
| focus | focus moves into the panel on open and returns to the launcher on close; every control carries a visible focus ring |
| the row control | its accessible name names the ROW — "Ask diagnostics about the booking for …" — because a table of identical "Ask diagnostics" buttons is unusable with a screen reader |
| the consent ticks | real checkboxes in a `fieldset` with a `legend` reading "For this conversation", each with its own label and description. A ticked box becomes a badge whose Clear button has its own accessible name ("Clear search for this conversation"), so two buttons that both read "Clear" are told apart. Focus moves to the Clear when a box is ticked and back to the box when it is cleared |
| the subject | "Asking about: …" is plain text beside a Clear button named "Clear: stop asking about …", which opens with its visible text as the badges' names do. Clearing moves focus to the question box, because the chip it sat in is gone |
| progress | `role="status"` + `aria-live="polite"`, announced without interrupting; the elapsed counter is `aria-hidden` so the sentence is heard once rather than a new number every second |
| provenance | the collapsed line is a `button` with `aria-expanded`; the caveat is IN the collapsed line, so it reaches a screen-reader user without them opening anything |
| narrow screens | below the `sm:` breakpoint the panel is a bottom sheet and a dragged pixel width is ignored, because it would fight the layout rather than help it; on iOS the panel lifts by the on-screen keyboard's height so the focused control stays visible |

## What the surface never shows

From #2378's own list, and enforced server-side rather than by what the components
happen to render: raw or model-generated SQL, raw tool arguments or unrestricted
result objects, provider request/response payloads, internal prompts or system
instructions, raw stack traces, credentials or tokens, fields the acting admin lacks
permission to read, unrestricted bulk personal data, and live Stripe/Xero/banking
reads.

The provenance line is held to the same rule: it names WHERE evidence came from and
WHAT was missing from it, never a record id, a personal field, a tool argument or a
row's contents.

## Related documents

- [`README.md`](README.md) — the hub: architecture, permissions, owner decisions.
- [`page-context.md`](page-context.md) — what the server accepts as a page selector.
- [`tools.md`](tools.md) — the tool substrate and its evidence states.
- [`../UX_FLOW_MAP.md`](../UX_FLOW_MAP.md) — where this sits among the app's flows.
- [`../guides/ai-help.md`](../guides/ai-help.md) — operator-facing help copy.
