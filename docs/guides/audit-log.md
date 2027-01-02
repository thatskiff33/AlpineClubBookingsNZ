# Audit Log

Audience: Operator

## What it is

A searchable timeline of everything the system records: member, booking,
finance, payment, Xero, admin, security, and privacy activity, each with the
actor who did it, the member it affected, the outcome, and (when present) the
request ID, IP, and retention class. Find it at **Admin → Help & system → Audit Log**
(`/admin/system/audit-log`).

For an entry made by a visitor's request, the IP is the address the proxy
nearest the app saw, the same one the rate limits count, not one the visitor can
choose by sending their own forwarding header (#5399). That holds only when the
club's proxies are set up as
[`DEPLOYMENT.md`](../../DEPLOYMENT.md#public-rate-limits-and-proxy-headers)
describes. Other entries can hold something else there: a scheduled job's tag,
or nothing at all.

The audit log is read-only — you can filter, search, expand a row for its full
detail, and drill through to the member or record it references, but you cannot
edit or delete an entry. Retention and optional archival are governed by the
[`AUDIT_RETENTION_ARCHIVE_RUNBOOK.md`](../AUDIT_RETENTION_ARCHIVE_RUNBOOK.md).

An entry kept as evidence of an incident skips its normal retention period
and is deleted **10 years after it was recorded**, from the audit log and from
its archive alike (#3939). An entry whose normal retention is longer than that
keeps it: preservation never shortens how long an entry is kept. The app marks
these entries itself: today, the entry for an admin capacity hold or
force-confirm that overbooked the lodge. Such an entry also keeps its IP address
and browser details. A preserved entry of a kind that is normally archived still
moves to the archive after 12 months, with those details; that relocates it, and
the 10-year limit applies there too. The Audit Log screen does not mark which
entries are preserved; the
[runbook](../AUDIT_RETENTION_ARCHIVE_RUNBOOK.md#incident-preserved-rows-are-kept-for-ten-years-3939)
explains the rule and has a read-only query to count them.

## When you'd use it

- A member asks "who changed my booking / membership / family group, and when?"
- You're investigating a payment, refund, or Xero sync that behaved unexpectedly
  and want the exact sequence of events.
- A security or privacy review needs the record of who accessed or acted on a
  member's data.

## Step-by-step

### Find the events you need

1. Go to **Admin → Help & system → Audit Log**. The most recent events load first, 25 per page.

   ![Audit Log with the filter bar (event type, category, member, date range, outcome, severity, entity, search) above the paged event table](../images/admin/admin-audit-log.png)

2. Narrow with the filter bar: pick an **Event Type** or **Category**, search a
   **Member** (and set **Member Scope** to *Involves*, *Actor*, or *Subject*),
   set a **date range**, or filter by **Outcome**, **Severity**, or **Entity**.
   The free-text **Search** matches the action, summary, request ID, or entity.
   Like the other admin text searches, it ignores letter case and treats `\`,
   `_` and `%` as ordinary characters. Searching for `john_smith` finds that
   text, rather than also finding `johnXsmith`.
3. Click a row to expand it for the **Details**, **Metadata**, request ID, IP,
   user agent, retention class, and every drill-down target. Use **Reset** to
   restore search, filters, and page while keeping unrelated URL context.

### Sharing or bookmarking a filtered view

The filters live in the page address, so a link or a bookmark restores the same
view. The **Member** filter travels as the member's **id only** — never their
name or email address, because a page address reaches browser history, every
proxy or CDN access log in front of the site, and the `Referer` header of any
link you follow out of the page (#2733). When the page loads such a link it looks
the member up and shows their name on the chip, so an id-only address still reads
normally.

If your role can read the audit log but not the membership roll (support access
without membership access), the name on the chip comes from the audit entries on
screen instead, and reads **Selected member** only when none of them names that
member. Either way the filter itself works — only the label depends on where the
name can be read from.

A bookmark saved **before** this change still has the name and email in it. From
the first time you open it, the page drops them from the address so they are not
carried on into new history entries or passed to the next page you click through
to. That is a fix going forward, not a clean-up: the visit itself has already been
recorded — in this browser's history, and in the access log of anything sitting in
front of the site — and nothing the page does afterwards can remove those. If that
matters for a particular bookmark, replace the bookmark and clear that history
entry on the machine that holds it.

## Settings reference

The audit log has no editable settings. Its filters:

| Filter | What it does |
| --- | --- |
| Event Type | Restrict to one recorded event action |
| Category | One of account, booking, payment, family, admin, security, lodge, xero, communication, privacy, system |
| Member + Member Scope | A specific member, matched as the actor, the subject, or either (*Involves*). Shared and bookmarked links carry the member's id only; the name on the chip is looked up from that id (#2733) |
| Date range | From/To, with the standard presets |
| Outcome | The recorded result (e.g. success/failure), from the events present |
| Severity | The recorded severity, from the events present |
| Entity | The record type the event touched |
| Search | Free text over action, summary, request ID, and entity |

Each row shows the timestamp, the category/severity/outcome badges, the summary
and machine `action`, the actor, the affected member (subject), the entity, and
primary drill-down links. Expanding a row reveals the request ID, IP, user
agent, **retention class**, raw details, and JSON metadata.

### Amounts read as amounts (#3533)

Money is stored as a whole number of cents — `2275`, not `22.75` — because
storing it any other way is how rounding errors get in
([`INV-MONEY-003`](../invariants/money.md)). That is right for the database and
wrong for a screen, so until this release an officer reconstructing a booking's
money read `"refundAmountCents": 2275` in the metadata panel and sentences like
`Manual refund task for 50% of 8450 cents`, and converted each one in their
head. A misread by a factor of a hundred was easy.

Now:

- **Every sentence a person reads states the amount**: `$84.50`, never
  `8450 cents`. That covers the audit trail's own details, operator report
  lines, cron summaries and error messages.
- **The metadata panel annotates every cents key** with the amount beside it —
  `"refundAmountCents": 2275,  // $22.75`. The stored number is still there,
  unchanged and still the thing repair and census tooling reads; the comment is
  a display annotation added by the screen, not a value in the database.

Nothing about the stored rows changed, and the two halves age differently
because of it:

- **A sentence is baked in when the row is written**, so entries written
  before this release still read `8450 cents` for ever. A written audit row is
  never rewritten ([`INV-OPS-012`](../invariants/operations.md)) — the trail
  would stop being a trail if it were.
- **The metadata annotation is added when you look**, so it applies to every
  entry however old. An entry from last year shows `// $22.75` beside its
  stored `2275` the next time it is expanded.

### Very large entries, and the older ones that look broken (#2704)

Some entries record structured evidence — a before-and-after snapshot, a list of
what changed — rather than a sentence. There is a size limit on that field, and
until this release an entry that ran past it was simply **cut off at the
thousandth character**, wherever that happened to fall.

That produced two problems on exactly the entries you most want to read.

- The expanded row showed a wall of broken text instead of named fields, with no
  metadata panel and none of the drill-through links.
- Worse, the cut could land **in the middle of a value**. An entry recording an
  amount of 1234567 could be stored showing `1`, with nothing on screen to say
  it was a fragment. Anyone reading it would have read a figure that was wrong
  by six orders of magnitude.

**From this release an entry that will not fit keeps whole fields instead.** It
records as many complete fields as there is room for, tells you how long the
full record was, and names the fields it could not keep. On a very wide entry
the list of names can itself run out of room; when that happens the entry also
carries `_droppedKeyCount`, the number of fields dropped altogether, so a short
list of names is never mistaken for the whole story. Which fields survive does
not depend on the order they were written in — the small ones are taken first,
so one long note cannot push the amount, the booking and the payment reference
off the entry. A long piece of *text* inside one is still shortened — you will
see `...[TRUNCATED]` at the end of it — but a number, an identifier or a date is
now either recorded in full or listed as dropped. **Nothing on the screen is
ever a piece of a value pretending to be the whole one.**

**Entries recorded before this release are read back the same way, as far as
that is possible.** The cut already happened and nothing can undo it, so the
screen rebuilds the fields that were complete before the cut and discards the
part that was not. Such an entry is marked `_recoveredFromTruncatedText` in its
metadata panel, and **the original stored text is still shown beside it** under
Details. That is deliberate: the rebuilt fields are a convenience, and the
stored text is the club's actual record. Nothing is rewritten in the database —
what changed is only how it is read.

One place is worth being exact about: a member's own booking page, which shows
the reason a payment failed. That page decides its own readership (see the note
at the end of the member section below) and **no code on it changed** — but it
reads the stored entry, so what it reads changed with everything else. It gets
*less*, not more. When the recorded reason was too long, the entry used to stop
being readable and the page fell back to showing the member the whole stored
record, punctuation and internal references and all; now it reads the recorded
reason itself, shortened if need be, or falls back to a plain sentence. That is
pinned by a test rather than argued, because "this cannot widen what a member
reads" is the kind of claim that has to be checked. On the member's own activity
history it changes nothing at all — that is decided by the rule in "What a
member reads on their own timeline", which reads neither this field nor its
shape.

### Categories, and what they are actually for

The **Category** on an entry is not a colour or a label for tidiness. It is the
only thing a *filtered* reader can filter on, so it decides two things: what the
Category filter above finds, and — for anyone using **AI Diagnostics** — which
permission somebody needs before the assistant will show them the event at all.

There are eleven, and each one belongs to exactly one AI Diagnostics area:

| Category | What records there | Who can correlate it in AI Diagnostics |
| --- | --- | --- |
| `admin` | The **catch-all for anything an administrator did** that has no narrower home — member merges, lifecycle decisions, imports, seasonal assignments, booking message wording, internet-banking settings, the club's GST periods and GST number, and settings for chores, lockers, work parties, lodges and lodge instructions. Also **an officer editing a member's record** — their fields, plus activate, deactivate and role changes — from the member page *and* from the bulk screen alike. Still the largest category by a long way | Support only |
| `security` | Credentials, password and magic-link policy, PIN login, sign-in problems, AI Diagnostics use itself, and **sending a member a password reset or a setup invite**. Bulk role changes used to record here and are now `admin`, with the member-page equivalent | Support only |
| `system` | Setup, backups, platform-level events | Support only |
| `booking` | Member-facing and automatic booking events, **and the booking rules themselves** — booking policies, booking periods, age tiers, seasons and promotional codes | Support **+ Bookings** |
| `payment` | Charges, refunds, credits, settlements, **subscription billing, member credit adjustments and fee configuration** | Support **+ Finance** |
| `xero` | Xero sync, mappings, reconciliation, **settings, replays and retries** | Support **+ Finance** |
| `lodge` | Rosters, guest arrival and departure, **all bed allocation** — an administrator's manual, bulk, range and approval actions as well as the automatic ones — **display layouts, templates, devices and the lodge display configuration, lodge kiosk accounts**, and **induction** (even though Induction sits under Membership) | Support **+ Lodge** |
| `account` | A member's **own** record: profile edits, notification preferences, membership cancellation, photos, **membership applications and nominations**. An officer *editing the record's fields or activating, deactivating or re-roling the member* is `admin` instead, whichever screen they used. Two things an officer does are deliberately still here, because the thing itself belongs to the member: changing a member's **photo** for them, and deciding a member's **cancellation** | Support **+ Membership** |
| `family` | Family groups, partner links, login-holder changes, **dependant links and unlinks** | Support **+ Membership** |
| `communication` | Bulk email, member notices, **delivery-suppression clearances**, credential-email reissues | Support **+ Membership** |
| `privacy` | **Deletion requests and the decisions on them**, member exports, member-guest lookups, **issue reports** (even though Issue Reports sits under Support) | Support **+ Membership** |

**An officer's AI app reads by the same column** (ALP-724). The audit log is an
AI app action (`search_audit_log`, see the [AI app guide](mcp-server.md)), and an
app is a model reading on the officer's behalf, not the officer at this screen. So
a connection searches only the entries whose category the officer's areas may
correlate in AI Diagnostics, whatever filters the app sends, and never an entry
with no category. Its answer leaves out the email addresses on the people an
entry names, IP addresses, browser details and the structured metadata. An
entry's title, description and details text reach the app as the officer reads
them here, so they can still name an address an email was sent to. The officer
still reads every entry here.

**Several of those rows changed in this release, and every one of them changes who
can see what.**

- **Communication entries now need Membership access to correlate**, not Support
  alone. Somebody with Support access only can no longer pull bulk-email or
  notice-delivery history through AI Diagnostics. That is deliberate: those
  entries carry the recipients' email addresses, so they are membership
  information, not general support information.
- **Family entries can now be correlated at all.** They previously belonged to no
  AI Diagnostics area, so family-group, partner-link and login-holder history was
  invisible to every one of its tools. It is now readable with Support plus
  Membership.
- **Bed allocation is now `lodge`, all of it.** It used to be filed two ways
  depending on who started it: the automatic promotions the platform performs
  when a booking changes were `lodge`, and the manual, bulk and range allocations
  an administrator performed were `admin`. Nobody could get a complete answer — a
  Lodge Manager pulling bed-allocation history got the automatic half and no sign
  that a manual half existed. The lodge display configuration moved with it: it
  was the last display setting still filed as `admin`.

  Two groups of people need **Lodge** access to correlate bed allocation in AI
  Diagnostics after this release and did not before: anyone holding **Support
  access alone**, and — worth naming, because these are the people who actually
  perform the allocations — a **Booking Officer holding Support and Bookings but
  not Lodge**. The bed-allocation screens are gated on Bookings, not Lodge, so a
  Booking Officer can still make every allocation and can still read the full
  record here on this screen, but will no longer see their own allocations
  through AI Diagnostics. Everyone in both groups keeps Admin → Help & system → Audit Log. This
  applies to the older allocations too, because the same release moves the
  entries already recorded — see below.

**None of the three changes affects what this screen shows you. Admin → Help & system → Audit Log
shows every entry to anyone with Support access**, exactly as before — the
categories above only govern the AI Diagnostics tools, which are deliberately
narrower.

**The bed-allocation entries you already had were moved too, so the Category
filter finds the whole run.** An entry normally keeps the category it was given
when it was written, and a category change in the code would therefore have split
bed-allocation history by date — filter by **Lodge** and you would see only
entries from this release onwards, filter by **Admin** and only the older ones,
and neither would answer "what happened to the beds that weekend" if the weekend
straddled the upgrade. This release avoids that: the upgrade rewrites the stored
category on exactly the bed-allocation and lodge-display entries whose recording
changed, and nothing else. Filtering by **Lodge** now returns the whole run,
however old.

Three things an operator should know about that rewrite:

- **It changed one field and nothing else.** The date, who did it, who it was
  about, the summary, the stored details and the retention date on every one of
  those entries are exactly as they were. Bed-allocation entries are kept for
  seven years and that is unchanged in both directions.
- **The upgrade records itself.** You will see one new entry, *"Upgrade moved
  historical bed-allocation and lodge-display activity records from the Admin
  category to Lodge"*, filed under **Admin**, carrying how many of *these*
  entries were in each category before and after. Read those figures as scoped to
  the rewrite: they count only the bed-allocation and lodge-display event names it
  matched, so they are far smaller than the number of Admin or Lodge entries the
  Category filter itself shows, and that is correct rather than a miscount. It is
  there deliberately: this is the club's
  own record that its history was rewritten, and it is filed under Admin so a
  Support-only operator — the person who just lost these entries from their AI
  Diagnostics view — can see why.
- **A handful of entries from the upgrade itself may still say Admin.** The
  rewrite runs a few minutes before the new version starts serving, so an
  allocation made in that window is recorded by the old version and filed the old
  way. Clear the filter (or use **All**) if you are chasing something from the
  upgrade window itself. The operator runbook asks whoever performs the upgrade to
  run the rewrite once more afterwards, which removes even those.

This is a different outcome from the `booking` → `payment` split described further
down, where the older entries genuinely do stay where they were.

**A larger set of entries moved in this release**, because 82 kinds of entry that
had never carried a category were given one. The bold items in the table above are
the new arrivals. Four things are worth an operator's attention:

- **Booking rules are now under Bookings.** A booking-policy, booking-period,
  age-tier, season or promotional-code change correlates through the Bookings
  tool. Nobody loses anything: these entries had no category at all before, so no
  AI Diagnostics tool could find them, whoever you were.
- **Money settings are now under Finance.** Subscription-billing changes, member
  credit adjustments and fee configuration correlate through the Finance tool, on
  the same "nobody loses anything" footing.
- **Only three kinds of entry joined the Support-only categories**: sending a
  member a password reset, sending a setup invite, and a bulk role change. The
  first two are about a *credential*, which is why they are `security` rather than
  `communication` or `account`; the bulk role change went to `security` at first
  and then to `admin`, in the change described below. AI Diagnostics never returns
  the stored details of an entry — only the action, category, severity, outcome,
  what kind of record it concerned and when — so the recipient's email address in
  those entries does not travel with them. With the personal-details box ticked it can
  also name the member recorded against an entry, for up to three entries a question
  ([asking who did something](ai-diagnostics.md#asking-who-did-something-or-whether-an-email-was-sent)).
- **An officer editing a member's record is now `admin` whichever screen they
  used**, and this is the one change in this release that takes something away
  from a member rather than from an operator. The same act used to be filed three
  ways: editing or deactivating one member from the member page recorded `admin`;
  doing it to a selection from the bulk screen recorded `account`; and a bulk role
  change recorded `security`. So the category — and therefore who could find the
  entry — depended on which screen the officer happened to open, which is exactly
  what the category is not supposed to mean.

  All three now record `admin`. **What a member loses:** they could see a bulk
  deactivation or bulk role change of their own account on their own profile
  timeline, and can no longer — but they never saw the same act done from the
  member page, so what actually changes is that the answer is now consistent
  instead of depending on the officer's route. Making these entries member-visible
  everywhere was the alternative and is a bigger decision: it will be taken per
  kind of entry, at the point each entry is recorded, rather than as a side effect
  of tidying the labels. That approach is decided but **not built yet**, so for now
  the category is the only control there is and these two kinds of entry are simply
  not on the member's timeline. **What an operator gains:** bulk deactivations and
  bulk role changes now correlate with **Support** access alone, where the bulk
  activate/deactivate half previously needed Membership too — the same access the
  member-page equivalent has always needed.

  **Three things an officer does are deliberately unchanged**, because what they
  touch belongs to the member rather than to the administration of the record: a
  member editing their own profile stays `account` (it is the member's own action);
  an officer changing a member's **photo** for them stays `account` and stays on
  that member's timeline, which was itself a deliberate correction in an earlier
  release; and an officer's decision on a member's **cancellation** stays `account`,
  because the member asked for it and should see the answer. The scope of this
  change is the member's fields, activation and roles — not "anything an officer
  did to a member".

  As with bed allocation, this moved where *new* entries are filed and rewrote
  nothing already recorded, so bulk member entries recorded before this release
  are still found under **Account** and **Security** and are still on the
  member's own timeline. Whether to rewrite them is a separate question, and the
  recommendation is to leave them alone — rewriting would take entries away from
  members who can see them today.
- **A few kinds of entry also change which Category filter finds them, so this is
  not purely a list of arrivals.** An entry with no category is placed by
  guesswork on its action name, and that guess can file one entry under *several*
  filters at once; an entry that carries a category is returned by that category
  and by **All**, and by nothing else. So: card payment results on a booking move
  out of **Bookings** into **Payments**; password resets and setup invites move
  out of **Account** into **Security**, and bulk role changes and bulk
  activate/deactivate out of **Account** into **Admin**; clearing a delivery
  suppression moves out of **Account** into **Communication**; credit
  adjustments, dependant links and unlinks, and deletion requests and the
  decisions on them stop doubling up under **Account** and now appear only under
  **Payments**, **Family** and **Privacy** respectively; and a login-holder swap
  stops doubling up under **Security** and appears only under **Family**. Nothing
  became unreadable — every one of these is still returned by **All** and by its
  own category — but the practical effect is worth knowing: on one member's
  timeline the Bookings filter will show their *older* payment results and not
  their newer ones, which is the same kind of event filed correctly rather than
  an entry going missing.

**One thing to expect on the member side.** Members see a slice of their own
activity on their profile page, and that slice is also chosen by category —
Account, Bookings, Payments, Family, Security, Communication and Privacy, never
Admin, Lodge, Xero or System. Three sets of entries were recorded under category
names that did not exist (`membership` on membership applications, `auth` on
sign-in bounces) or under `admin` (an administrator changing a member's photo for
them), so members could not see them; corrected to real categories, they now
appear — and the photo one **stays** corrected, because the photo is the member's
own whoever uploaded it. Two sets moved the other way in the same release: a bulk
deactivation and a bulk role change of a member's own account are now `admin`, so
they leave the member's timeline — see the officer-edit change above for why, and
note that entries already recorded keep the category they were written with and
stay visible. If the two look inconsistent, the line between them is *what was
touched*: a member's own photo or their own cancellation request stays theirs to
see, while the administration of their record — fields, activation, roles — does
not. Each entry concerns the member reading it, and a member's view never
shows the stored metadata, the request ID, the IP address, the user agent, the
retention class or any drill-down link. Whether it shows the entry's own
free-text line is decided by what the entry **declares** for the member — see
"What a member reads on their own timeline" below, which replaced an older rule
that dropped the line whenever the entry recorded structured data rather than a
sentence. Nothing about the size or the shape of what was recorded decides it
any more. If a member asks why sign-in entries have started appearing, that is
why.

**Member deletions, archives and family suggestions stay Admin (owner decision,
20 Nov 2026, #5265).** Eight kinds of entry were held for this decision: an
officer requesting, approving or rejecting a member's deletion or archiving (six
kinds), and hiding or resetting a family-link suggestion (two). All eight stay
under **Admin**, so members never see them. Moving the first six would show the
member being deleted or archived who asked for it, the reason the officer typed
and, for an officer who is not an administrator, that officer's name; moving the
other two would put each entry on the acting officer's own timeline. The member's
own deletion request and the decisions on it are a different event and stay under
**Privacy**, on that member's timeline. Reopening any of the eight is a fresh
owner decision.

**A second thing on the member side, from this release.** Twenty-six of the kinds
of entry that gained a category are now inside the member-visible slice when they
were not before. Almost all of them are club-wide rules — booking policies,
seasons, promotional codes, subscription-billing settings — recorded against the
administrator who made the change, so the only member timeline they reach is that
administrator's own. Two reach an ordinary member, and both are about that member:
an **issue report** appears for the member who filed it, and a change to a
member's **billing family** appears for the member it was made for. Neither shows
the request ID, the IP or any drill-down link, and neither shows the stored
details either — neither declares anything for the member, and an entry that
declares nothing shows nothing. That was once a statement about their *shape*,
with a size exception: an issue report records the page address and title the
member was on, and a page address long enough to be clipped stopped reading as
structured, so the clipped text was shown. Both the rule and its exception are
gone; what governs now is the declaration.
**They do name who acted, unless that person is a Full Admin.** A member's
view renders a Full
Admin as "Club admin", but a scoped officer — a Finance Manager, say, who is not
a Full Admin — is rendered by name. That is how every entry a member can already
see has always worked; the billing-family entry is simply one more of them. If
your club would rather scoped officers were anonymous on the member timeline,
that is a change to the member view, not to these categories. Nothing that a
member should not see about themselves became visible, and nothing stopped being
visible to anybody. What *did* change for some entries is which Category filter
returns them — the fourth bullet above lists the moves, and they apply on a
member's own timeline too.

**A place other than this screen where an entry's own words are read.** The
category decides who finds an entry *here*, and on a member's own timeline. It is
not the only surface that shows what an entry says. From this release, a booking
that has lost its required adult member cover shows the reason on the booking's
own page, under **Adult member cover flagged**, in the words that were recorded —
which may be an officer's free-text override reason.

Who sees it: **anyone with booking-edit access** (Full Admins, and Booking
Officers through the `bookings:edit` permission). Not the booking's own member,
and not a view-only booking admin. That is a deliberate decision of the club
owner, taken on 4 September 2026 over the narrower alternative of showing only
the member's own recorded decision, and the reason is that an officer following
the queue's **Review booking** button has to be able to see why the booking is
flagged — without it they saw a generic cause and guessed. It is worth knowing
because the entry's own category is `admin`, which on this screen is Support only:
a Booking Officer who cannot find the entry in the Audit Log can still read its
words on the booking.

A **view-only** booking admin sees the queue on **Admin → Bookings → Bookings** — which
booking, whose, which nights, how many uncovered guest-nights and the cause label
— and, on the booking itself, no reason. That is the same line drawn twice:
noticing that a booking needs attention and reading an officer's private note
about it are different permissions, and the queue row carries no free text of its
own. Nothing on it is information a view-only booking admin cannot already see on
the bookings list.

Two mismatches are worth remembering when you search, because they look like
mistakes and are not. **Induction** entries are `lodge`, not membership. **Issue
report** entries are `privacy`, not admin. Both follow the *information* in the
entry rather than the menu the screen sits under, and both are left that way on
purpose — filing issue reports under `admin` would have made them readable by
more people, not fewer.

### What a member reads on their own timeline (#2695)

A member can see some of these entries about themselves, on their own profile
page. Which entries they see is the Category, as above. **What they read of each
one is a separate decision, and from this release the club makes it on purpose.**

It used to be made by accident. An entry's free-text note was shown to the member
whenever it happened to be an ordinary sentence, and hidden whenever it happened
to be stored as structured data — a difference nobody chose and nobody could see
from the screen. Two consequences were live:

- An administrator declining an account-deletion request typed a note on the same
  form as the **Do not notify the member** tick, and the member read the note on
  their own timeline anyway. The tick suppressed the email and nothing else.
- A member receiving a credit adjustment read a sentence written for officers,
  naming two internal record numbers and the member who requested it.

Now each event states what the member may read, and **an event that says nothing
shows the member nothing**. So a new kind of entry can never publish an officer's
words by accident; somebody has to decide to publish them.

**What a member sees today**, and it is deliberately a short list:

- the **reason for a credit adjustment** — why their balance moved, which is the
  only explanation they ever get for it, now written for them rather than
  borrowed from the officers' copy;
- the **note on a booking decision** — review approve or decline, a booking change
  request, and a policy-exception decision. This is the note the member already
  reads with the decision: on a booking review it is shown on their own booking
  page as the **Admin note**, and on the other two it is emailed with the
  decision. The officer's *private* note has never been on the audit entry at
  all. A policy-exception *approval* written without a note publishes nothing —
  what the entry records in that case is the internal code for the rule that was
  waived, which is not a sentence written for anybody.

Everything else shows the member what happened, when, and who did it — and not an
officer's free text. **Officers lose nothing:** every entry keeps its full wording
on this screen.

**The same rule now covers the download.** Profile → Export my data used to put
the stored note of every entry about that member into the file, whatever it said
— so a deletion-decline note written under **Do not notify the member** came back
in the download even though it had never appeared on screen. The file now carries
the same words the member's own history shows, and nothing else.

**Three things worth knowing.** The change applies to entries recorded *before*
this release too, so a deletion-decline note written last year stops being visible
to the member from the day you upgrade. Nothing is deleted — the note is still
here, for anyone with the access to read this screen. **That cuts both ways:** an
older entry states nothing about the member either, so a member who received a
credit adjustment last season no longer sees the recorded reason for it. The
credit, its amount and its date are unaffected, and the reason is still on the
entry for you to read. And the two levers are separate: a Category change moves
whole *entries* on and off a member's timeline, while this decides the *words*
within one. Neither does the other's job.

**One member-facing screen is outside this rule, on purpose.** A member's own
booking page shows the reason a payment failed, which is read from the entry the
payment attempt wrote. That page decides its own readership — it is the surface
the owner ruled on in September 2026 — and this rule governs the audit history
and the data download rather than every page that happens to quote an entry.

### Some entries have no category at all

`Category` is optional in the database, and **82 of the platform's places that
record an audit entry used not to set one**. As of this release **none do**: every
place now records a category, measured on every build rather than estimated.

**And a new one can no longer forget.** Recording an entry without a category is
now refused three separate ways. Giving the 82 places a category and stopping the
*next* one being written the same way were two separate pieces of work, done in
that order and both landing in this release; this is the second:

1. **It does not compile.** The category is a required field on both ways the
   platform records an entry, so a developer who leaves it out gets an error
   before the code runs at all.
2. **It is refused at the moment of writing.** If a category reaches the
   recording step that is not one of the eleven on this page — a typo, an
   invented name, an empty value — the entry is refused rather than stored
   unreadable. Where that entry is part of a change being saved, the change is
   abandoned with it, which is the same thing that already happens if the entry
   cannot be written for any other reason: the record and the change it describes
   succeed together or not at all.
3. **The build still counts them**, for the two kinds of writer the first two
   cannot see — a database migration writing the table directly, and a
   maintenance script outside the normal path.

The practical effect for you: an entry recorded the ordinary way — through the
platform’s own recording step, which is how every place in the platform does it,
cannot be born without a category any more. **It is not a mathematical
guarantee**, and it is worth saying so rather than overclaiming: someone writing
directly to the database table in a migration, or building a query by hand, is
outside the first two refusals, which is exactly what the third one is for. Six
specific ways of slipping past the build's count were found while reviewing this
change and all six were closed, each with its own test. Your **older** history is
a different matter, and the rest of this section is about that.

**Entries recorded before the category became mandatory had none**, and there
was no way to tell from the entry itself. **This release fills those in, once,
from an exact list** (#2581). The upgrade gives each older entry the category its
event type records today — matched by the entry's exact event name against a
reviewed list of event types, never by pattern or by guessing from the name. On
the deployment the list was measured on, that was 1,885 entries across 83 event
types; every one of the 83 was proven against the code that records that event
type now, or, for three event types the platform no longer records at all,
against the code that used to. The upgrade changes **one field** on those
entries. The date, who did it, who it was about, the summary, the stored details
and the retention fields are exactly as they were — and see the retention note
below for what that means.

**Four older entries had a category that was not a recognised value** (`EMAIL`
on two, `membership` on two), written before the list of eleven was closed. No
filter or tool could find them under those names. The club's owner decided they
are corrected in the same upgrade to the value their event type records today,
named individually; no other entry that already had a category is touched.

**Which older entries still have no category.** Only an event type that is not
on the list — which can only happen on a deployment whose history differs from
the one the list was measured on — is left exactly as it was. For such an entry,
everything in the next two paragraphs still applies.

**Members' own activity pages.** Giving an entry a category can move it onto,
or off, the page a member sees about their own account, and the repository
treats that as the club owner's decision rather than the upgrade's. The owner
decided it on 13 September 2026: **no older entry leaves the page of any member
other than the officer who acted** — the only entries that leave a page are
three Xero invoice runs that leave the acting officer's own page (they were there
only because the guess read "INVOICE" as Payments). In particular, a bulk
deactivation or reactivation recorded before the category
became mandatory stays on the deactivated member's own page — it is filed under
**Account**, the category that event carried at the time, rather than the
**Admin** it is filed under today — so a member keeps sight of their own
deactivation, exactly as the owner decided for the already-categorised entries of
that era. A small number of older entries *appear* on a page for the first time:
almost all on the acting officer's own page (the club's booking-rule, promotion,
fee and billing settings they changed), plus three billing-family selections now
visible to the member they were about, two issue reports visible to the member
who reported them, and one nomination replacement visible to the replacement
nominator. Disclosure to the person concerned, and no withdrawal from anyone but
the acting officer.

**On this screen every uncategorised entry is still listed**, and the Category
filter tries to place it: when you pick a category it also matches uncategorised
entries whose action *looks* like that category. Treat that as a helpful guess
rather than a guarantee — it is pattern-matching on the action name, it has no
rules at all for *System*, and it can miss. **If you are looking for something
specific and the category filter comes up short, clear it and search by event
type, member or date instead** — the entry is there. For entries that *did* gain
a category, the stored category now decides where the filter places them, so a
few older entries answer to a different filter than they used to: a setup invite
sent before the upgrade is now under *Security* rather than *Account*, a Xero
invoice run under *Xero* rather than *Payments*.

**In AI Diagnostics an uncategorised entry is invisible.** Those tools filter on
the stored category and nothing else, so an entry without one is returned by
none of them, and the assistant is told to say so and point you here. After this
upgrade that now applies only to the entries described two paragraphs above; the
older entries that gained a category are correlated by the same tool, behind the
same permission, as new entries of that event type. **Still confirm on this
screen before concluding an event did not occur**, because the disclosure is
honest rather than hypothetical.

**You will see the upgrade record itself.** One new entry, *"Upgrade gave
historical activity records with no category the category their event type
records today…"*, filed under **Admin**, carries how many entries had no category
before, how many were given one (by category and by event type), the four
corrections, and how many were left. The upgrade notes explain how to read it.

**Why the column stays optional.** With the fill-in done, the database could in
principle refuse an entry with no category. It does not, and that is deliberate:
any deployment whose history holds an event type not on the list still has
entries with no category, and refusing them would mean inventing a category for
evidence that has none — which
is the one thing this whole change refused to do. A constraint stays a separate
decision for after this release has run and its record has been read.

**The retention change the previous release made, stated plainly because it is
real.** An entry recorded with no category also got no retention class and no
expiry, so those entries were kept indefinitely rather than aging out. Now that
all 82 kinds record a category, **new** entries of those kinds are classified
`critical` and carry a **seven-year** expiry from the day they are recorded — the
longest class the platform has, and the same one a booking or payment entry
already gets. Two things follow: nothing is deleted sooner than seven years from
now because of this, and **the older entries are still untouched on retention** —
giving them a category (above) deliberately did *not* give them an expiry, so
each keeps whatever retention it was recorded with (none, for every one of those
writers, so they are kept indefinitely).

**The decision on those older entries (owner, 20 Nov 2026, #5265): seven years
from the day each was recorded.** They get the same seven-year expiry as a new
entry, counted from their own recorded date, so any already older than seven
years are deleted for good at the nightly clean-up after it is applied.
**Nothing changes until the owner runs the apply**: `pnpm run
audit:expiry-backfill` first reports the counts by kind and how many would be
deleted, and its apply asks for both numbers back. Until then the older
entries are still kept. The steps are in the
[retention runbook](../AUDIT_RETENTION_ARCHIVE_RUNBOOK.md#older-entries-with-no-expiry-5265).
If your club needs some of these kept beyond seven years, say so before that
horizon; it is a setting, not a law.

**What "expires" means for these entries: deletion, not filing.** The archive
only takes the two shorter-lived classes, so a `critical` entry is never copied
anywhere — at seven years it is deleted outright and there is no second copy to
go back to. That is already true of every booking and payment entry, so it is not
new; it is worth knowing here because it now also covers the record of a
**deletion decision**.

**What that does and does not put at risk**, because it is easy to overstate.
The deletion *request* itself survives: approving one anonymises the member's own
record in place rather than deleting it, so the request stays on file — which
member asked, that the club approved it, and when — with no expiry of its own.
What only the activity entry holds is the administrator's IP address, how many
future bookings the erasure cancelled, and which family links it detached. Add
*who* approved it whenever the approval had no bookings to cancel: that case is
finalised in one step and records the outcome on the request without stamping the
reviewer on it, so the activity entry is the only attribution. Seven years is a
long time and nothing goes before 2033, but if the club wants that particular
record kept permanently, it is a one-line change at the writer and it should be
made deliberately rather than discovered in 2033.

**Older entries with no severity are no longer kept by accident (#3524).** An
old entry that has no retention class and was never given a severity used to
be kept indefinitely, even after its expiry date had passed. That was a side
effect of how the database reads an empty value, not a choice anyone made. Such
an entry is now treated as not critical and is deleted when its expiry date
passes, like its peers. The first nightly run after the upgrade deletes the
ones already past their date, once. Entries recorded with **no** expiry date
are unaffected and are still kept. The
[retention runbook](../AUDIT_RETENTION_ARCHIVE_RUNBOOK.md#unclassified-rows-with-no-severity-3524)
has the read-only query that counts them on a copy before you upgrade.

**An entry with an unrecognised retention class is no longer kept forever
(#3940).** The retention class is stored as plain text, so a value the app does
not recognise (a typo, a hand-written database change, a restored backup) used
to match no rule and was never deleted. Such an entry is now treated exactly
like one with no class: deleted at its expiry date unless its severity is
critical, which keeps it seven years; incident evidence keeps its ten-year
floor, and an entry with no expiry date is still kept. A census keeps the app's
own writers on the four known classes.

### Booking-policy entries

From this release, a `group-discount.update`, `cancellation-policy.update`,
`booking-period.update`, or `minimum-stay-policy.update` entry recorded **from
the admin screens** always reflects a real change: the Booking Policies forms
keep **Save** disabled until the form actually differs from what is stored, so
opening **Edit** and saving without touching anything can no longer write an
entry.

The same now holds for the row-level **Activate** / **Deactivate** buttons on
booking periods and minimum-stay policies, which write through the same two
`*.update` actions. Those are not form saves — they are one-click writes — so
they were never covered by the Save gate; a quick double-click used to send the
same new value twice and record the second as an update whose `before` and
`after` were identical. Each button is now disabled for the round trip and
guarded against a repeat click, so one click is one entry.

The red **Delete** button on a minimum-stay policy records
`minimum-stay-policy.delete`, not an `*.update`. It is a **soft** delete: the
policy is marked inactive and stops applying, but the row is kept and stays
listed in the admin screen, where **Activate** can bring it back. Read the
entry as "taken out of use", not as "erased".

Two caveats. Entries recorded *before* this release may still be no-ops, so
treat an older pair of identical `before`/`after` values as "nothing changed"
rather than as a mystery. And the guarantee is a property of the admin screens,
not of the write routes — a script or integration calling the API directly with
`bookings:edit` can still submit an unchanged body and get an entry.

### Expected arrival time entries (#2621)

From this release, setting or clearing a booking's **expected arrival time**
records an entry — `booking.expected_arrival_time.set` or
`booking.expected_arrival_time.cleared`, both in the **Booking** category, so
filtering the action on `booking.expected_arrival_time` returns the field's whole
history on a booking rather than only the changes that added a value. Before this
release neither wrote anything at all, so **there is no history for changes made
earlier**: no entries on an older booking means the field was never audited, not
that nobody touched it.

Three things the entry tells you that the field itself cannot.

- **Who it is about is the booking's owner, not whoever pressed the button.** A
  Full Administrator or Booking Officer may set the time on any member's booking,
  so the member you search for under **Member Scope → Subject** is the owner; the
  actor column names the person who made the change. The metadata also carries
  `onBehalf`, which is `true` when an officer changed it for the member and
  `false` when the member changed their own — the same flag member-photo entries
  use for the same owner-or-admin pair, so you read it the same way.
- **What it changed from.** Both entries show `old → new` in **Details**, using
  the stored 24-hour form — a first-ever set reads `(not set) → 17:30`, and a
  clear reads `17:30 → (not set)` — with the same pair in metadata as
  `previousExpectedArrivalTime` and
  `newExpectedArrivalTime`. The **cleared** entry is the important one: clearing
  overwrites the only copy of the time, so that entry is the only way to find out
  what a booking's arrival time used to say.
- **That the pair is trustworthy under concurrent edits.** The old value is read
  inside the same database transaction as the write, so if two people save at the
  same moment the two entries chain honestly (`A → B`, then `B → C`) instead of
  both claiming to have replaced `A`.

Entries are written only after the change is saved, so a refused change records
nothing at all — a time outside the allowed values (the field takes the hour or
the half hour), a booking already past its check-in date, a cancelled or
completed booking, or a caller without permission.

### Booking invoice, credit-note and statement downloads (#5066, #5292)

Every successful **Download invoice** or, when the club's Xero module is on,
**Download credit note** or **Download statement** on a booking page records
one entry in the **Booking** category: `booking.invoice.downloaded`,
`booking.credit_note.downloaded` or `booking.statement.downloaded`.

- **Who it is about is the booking's owner.** The actor is whoever downloaded
  it; the subject is the owner (none for an organisation-owned booking). The
  metadata's `onBehalf` is `true` when an officer or admin downloaded it.
- **Which document.** The metadata carries the Xero invoice number, or the
  credit note's number and what it was for (`creditNoteKind`: a change, a
  refund, account credit, or account credit used).
- **Only real downloads.** The entry is written after Xero has returned the
  PDF, and if it cannot be written the PDF is not handed over. A refused,
  throttled or failed download records nothing.
- **With Xero off** (#5066 slice 2), the invoice the app makes itself records
  the same `booking.invoice.downloaded` entry, summarised "Booking invoice
  generated and downloaded", with `source` `GENERATED` and what was issued:
  the document's date (`documentDate`), its total and balance in cents
  (`totalCents`, `balanceCents`), whether it was marked Not yet approved
  (`notYetApproved`) and its title (`documentTitle`). A Tax invoice (#5291) also
  records the GST number and the GST printed on it (`gstNumber`, `gstCents`).
  The document has no number and is not stored, so this
  entry is the club's record of what it sent.
- **The statement** (#5292), offered beside Xero's invoice only, records
  `booking.statement.downloaded`, summarised "Booking statement generated and
  downloaded", with `source` `APP` (made from the app's records, with no call
  to Xero), the Xero invoice number it sits beside (`xeroInvoiceNumber`), the
  document's date (`documentDate`), its booking total, change fees and
  balance in cents as printed (`bookingTotalCents`, without the change fee,
  unlike the generated invoice's `totalCents`; `changeFeeCents`;
  `balanceCents`), when the balance falls due (`balanceWhen`:
  `NOW`, `AFTER_REVIEW` or `AFTER_CONFIRMATION`) and how many credit notes it
  listed (`creditNoteCount`). It is not stored either.

### Email inheritance source entries (#2822)

A member with no address of their own can inherit one from a direct parent, and
that routing **re-resolves automatically** — when the parent's address is added,
changed or removed, when a lifecycle change moves someone across the "can be a
contact of record" line, when a family link changes, or when the nightly sweep
repairs a stale pointer. From this release, every time that automatic
re-resolution actually **moves a member's effective email source**, it records
one `member.email-inheritance-source.changed` entry in the **Family** category.

Read it as "who this member's mail now routes to, and why it changed":

- **It records only real changes.** A reconciliation that recomputes the same
  source writes nothing, and the daily sweep records only the members it actually
  re-pointed — not every member it examined. No entry on a member does not mean
  the routing was never checked; it means it never moved.
- **What it changed from and to, by member id.** The **Metadata** carries the
  subject member, the previous effective source member id (or none), the new
  source member id (or none), and the trigger. A **clear** is the same action
  with no new source — that entry is the record that a member stopped inheriting
  and now needs a contact of record chosen. **No email address is ever stored**
  in the entry: it explains who the routing moved between by id, not by address.
- **Why it ran, from a fixed vocabulary** rather than guessed from a screen
  name: `source-member-change` (a member's own record was edited — address,
  hand-picked source, a self-service or delegated save), `family-link-change`
  (a dependant link or a login-holder transfer), `lifecycle-eligibility-change`
  (an age-tier move, a seasonal roll-forward, a departure/anonymisation),
  `nomination-promotion` (an application promotion made someone a usable source),
  `member-merge`, and `scheduled-sweep` (the nightly backstop).
- **Who caused it.** A human-triggered change names the acting member or officer.
  A change the nightly sweep or the age-up cron found has **no human to name**, so
  the actor is recorded as **System** rather than a person who did not do it.
- **It is atomic with the routing change.** The entry is written inside the same
  database transaction as the pointer it describes, so a change that rolls back
  takes its entry with it — there is never an entry for a routing change that did
  not commit, nor a committed change without one.

Category **Family** means membership access correlates it in AI Diagnostics, and
that the subject member may see it on their own timeline — as the **generic
event only**. A member's view shows the summary and never the source member ids,
the metadata, the request id or any drill-down; those stay on the admin screen.
Retention is **standard** (the normal audit archive lifecycle).

### Xero connection and two-factor entries (#3454)

Changes to two stored secrets are recorded under **Security**. Each entry is
written in the same database transaction as the change, so an entry cannot exist
for a change that did not happen, and a change cannot happen without its entry.

| Action | Written when | Who it names |
| --- | --- | --- |
| `integration.credential.set` on `xero-oauth:token-set` | Xero is connected (`cause: oauth-connect`), or its access token is refreshed automatically (`cause: token-refresh`) | The connecting administrator, or **System** with `systemActor: xero-token-refresh` |
| `integration.credential.deleted` on `xero-oauth:token-set` | Xero is disconnected (`cause: oauth-disconnect`), or the tokens are destroyed because somebody saved a new Xero client id or secret (`cause: verify-reset`) | The administrator |
| `security.two_factor.enrolled` | A member turns on two-factor sign-in | The member themself |
| `security.two_factor.passkey_registered` | A member saves a passkey | The member themself. Metadata is the name and credential id, never the public key |
| `security.two_factor.passkey_removed` | A member removes a passkey | The member themself. Metadata is the name and credential id |
| `security.two_factor.passkey_counter_regressed` | A passkey reports a counter that went backwards, or a counter update lost the compare-and-set | The member themself. Metadata is the credential id and the two counters |
| `security.two_factor.recovery_codes_replaced` | A member replaces their recovery codes, which invalidates every unused one | The member themself |
| `security.two_factor.cleared` | An account erasure, or the former-member retention job (#4457), clears a member's second factor | The administrator who approved the erasure, or **System** with `systemActor: former-member-anonymisation` |
| `security.two_factor.secret_rewrapped` | `pnpm run data-keys:reencrypt` re-encrypts the member's authenticator secret, unchanged, under the current data-encryption key (#4456); their app keeps working | **System** with `systemActor: data-key-reencrypt` |
| `security.two_factor.recovery_codes_retired` | The same command, with `--retire-legacy-recovery-codes`, retires the member's unused recovery codes issued before the data-encryption key (#4456); `recoveryCodesRetired` is the count | **System** with `systemActor: data-key-reencrypt` |
| `integration.credential.set` with `cause: data-key-reencrypt` | The same command re-encrypts a stored credential, unchanged, under the current data-encryption key (#4456) | **System** with `systemActor: data-key-reencrypt` |

**Finding out why the Xero connection broke.** A verify-reset entry carries
`causedByCredential` (for example `xero:client_secret`). It shares a request ID
with the `integration.credential.set` entry for that credential, because both
were one save. No entry stores a token, a secret or any part of one. Expect a
refresh entry roughly every half hour while Xero is in use.

**What the member sees.** An enrolment appears on the member's own activity
history as the event, its time and who did it. It declares no member-facing text
(see "What a member reads on their own timeline" above), and it never shows the
stored details. An erasure's clear concerns an account that no longer has a
login.

### Member-guest entries (#2308 / #2388)

The "+ Add Member Guest" feature writes four `privacy`-category actions. Two of
them contain things you should know are there before you give somebody audit
access.

| Action | Written when | What it contains |
| --- | --- | --- |
| `member_guest.resolve_email` | Every time a member looks another member up by email address in the booking wizard — including when nothing was found, and when they hit the speed limit | **The full email address they typed**, and how many people it matched. The address is stored deliberately: a domain alone cannot tell probing one household from probing forty. Kept for two years (`sensitive_access`) |
| `member_guest.search` | Every name-search keystroke batch, where the club turned name search on — including fragments too short to run a query, and blocked ones | **The name fragment they typed** (up to 64 characters), the number of results, and whether the list was truncated. Kept for ninety days (`diagnostic_high_volume`), because this is the high-volume one |
| `member_guest.add_refused` | Every time a member is refused when adding somebody outside their own family group | The member who tried and the member they tried to add. Kept for two years |
| `member_guest.repeated_refusal` | When one member has been refused several times in 24 hours against the **same** other member. **Once per pair per 24 hours** — it is raised on the crossing, not on every refusal after it | Both members, and the count at the moment it was raised. Severity **important**, so it stands out |

**Be clear about the first two with your committee.** Anyone who can read the
audit log can see the email addresses and names members typed into the finder.
That is the price of being able to detect somebody working through the roll, and
it is why the search settings ship off.

**A `member_guest.repeated_refusal` entry is not an alarm and nothing was
blocked.** By an explicit owner decision, repeated refusals are recorded for a
person to look at and never acted on automatically: a member trying five
different weekends to find one that suits a friend produces exactly the same
pattern as somebody probing, and only a human who knows both people can tell
them apart. Treat it as a conversation to have if it keeps happening.

### Guest promo-code lookups (#3492)

When a booker reaches the review step or the booking's edit panel with member
guests on the booking, the app looks up which of those guests' assigned promo codes it may offer as chips.
Each lookup writes one `promo_code.guest_lookup` entry, category `privacy`.

| Action | Written when | What it contains |
| --- | --- | --- |
| `promo_code.guest_lookup` | Each lookup that reads a booking's guests or names at least one member guest, from the booking wizard, the booking edit panel or Book on Behalf | Who asked, the booking (when it exists), how many guests were looked at, **which members' codes were shown**, and how many codes. When an officer books on a member's behalf, the officer is recorded as the one who asked, and the member they booked for is in the entry's details (`onBehalfOfMemberId`). Kept for two years (`sensitive_access`) |

Only the codes of family guests, or of guests the booking treats as confirmed
(they accepted, the club only notifies, an officer added them, or the booking
predates guest consent), are ever read, and the booker sees only each code and
its benefit. The
booker's own activity history shows the entry's title and nothing else.

### Late card payments refunded automatically (#4131)

When a card payment goes through after its booking was cancelled, the app
refunds it automatically and writes one `booking.payment.refunded_after_cancellation`
entry, category `payment`. The refund always comes off that payment's own card
charge. On the booking's own payment the details add up: `amountCents`, the
whole late payment, is `refundedNowCents` plus `alreadyRefundedOnCaptureCents`
when that is present.

| Field | What it means |
| --- | --- |
| `refundId` | The Stripe refund this event made, or `null` when it sent nothing (then `noRefundSentReason` says why) |
| `refundedNowCents` | What went back to the card now |
| `alreadyRefundedOnCaptureCents` | Present only when part of the payment had already been refunded, for example in the Stripe dashboard. Not asked for again, and never taken from another card charge instead |
| `recordLost` | Present (`true`) when the app could not save the "Refunded automatically" row at the time. The email still went out; the row is saved later, as below |
| `recoveredLostRecord` | Present (`true`) only on an entry written late, because the server stopped before it could write this entry or send the email at the time of the refund. Then `refundedCents` is what Stripe shows went back, and the email is sent with it |

**When the row is saved later (#4149).** If the "Refunded automatically" row
could not be saved at the moment of the refund, the app saves it when Stripe
sends the payment notice again, or overnight at the latest, and writes one
`booking.payment.auto_refund_record_recovered` entry, category `payment`. It
sends the email again unless the refund's own entry shows the row was saved
then: the first email may have failed with the row, and a second copy is better
than none.

| Field | What it means |
| --- | --- |
| `paymentIntentId`, `refundId` | The late payment, and the first refund Stripe shows the app sent for it |
| `amountCents` | The whole late payment |
| `refundedCents` | What Stripe shows went back, across the refunds the app sent for it |
| `kind` | `primary` for the booking's own payment, `modification_additional` for a payment for a change |
| `refundTimeReport` | What the refund left at the time: `none` (the server stopped first, so the recovery wrote the refund's entry too), `record_lost` (its entry says the row could not be saved), or `reported` (an older entry from a refund whose row did save) |
| `alertSent` | Whether this recovery sent the email |
| `repairRefund` | Present (`true`) when the refund was the booking repair tool's own: its record is written as the repair tool writes it, with no "refunded automatically" entry or email |

**A late payment refunded some other way (#4170).** If a card payment that
arrived after its booking was cancelled is refunded outside the app - in the
Stripe dashboard, say, even before Stripe's own "payment succeeded" notice
reached the app - the app writes one
`booking.payment.late_capture_refunded_outside_app` entry, category `payment`,
severity `important`, with `paymentIntentId`, `refundIds`, `refundedCents` and
`creditNoteQueued: false`, and emails everyone who can edit Finance, once for
that payment (the email shows what was refunded outside the app, never the
app's own refunds of it), through its own alert that cannot be switched off (*Late payment
refunded outside the app - check Xero*); if that email could not be sent, the
nightly check sends it. No Xero credit note is raised for it, because
Xero never received that payment; record it by hand only if it was recorded
there. A refund the app's own repair tool made is not one of these.

**An extra whose Xero invoice was held back (ALP-1125).** When a price
reduction leaves a member a smaller extra to pay, that amount normally gets its
own Xero invoice. Where another invoice for the same booking change is on its
way, was already sent, or may be in Xero, the app does not send a second one
beside it. It writes one `booking.reissuedAsk.invoiceNotQueued` entry for that
change, category `payment`, severity `important`, with the amount
(`invoiceCents`) and the booking change. The same entry is written, with its own
wording, for an extra a booking change added, where a later change or a recovered
card request finds its invoice held back (ALP-1154). Raise nothing by hand while
an operation for that change is queued, running or waiting for a card payment in
**Xero Operations**: the app may still send it. Then press **Mark non-replayable**
on every failed operation for that change (ALP-1179), check the booking's invoices
in Xero and bill by hand only what none of them bills. An amount settled
after the mark is billed on an invoice of its own or left to an officer, never
added to the part you marked, so look for that invoice too. The same entry is
written, saying so, where an officer's mark on an earlier invoice for that change
held this one back (ALP-1225). An invoice you find voided
may have been voided on purpose: find out why before you bill it again. Only once
everything owed for that change is billed, mark every failed operation for it
resolved in **Xero Operations**.

**An overlap marked as sorted in Xero (#5682).** When finance says an earlier
grant's overlap with a Xero overpayment was already settled in Xero, each step
writes an entry, category `payment`:
`member.credit.overlap_mark.request`, `.approve`, `.reject` and `.withdraw`. It
names the grant's request, the Xero record, the amount, who asked and the
reason; a withdrawal adds why. No credit moves, so the amount has no sign and
the member is not told
([how marks work](xero.md#marking-an-overlap-as-sorted-in-xero)).

**A refund of card money the booking's Xero invoice never received (#4322).**
Some card payments never reach the booking's Xero invoice: a second payment
for a booking that was already paid (refunded automatically, or kept for an
officer to check), a card payment replaced by a bank transfer, or a payment
the app never recorded as paid. When Stripe tells the app such a payment was
refunded, the app records the refund and writes one
`booking.payment.unreceived_capture_refunded` entry, category `payment`,
severity `important`. It raises no Xero refund credit note for it, and the
nightly check leaves the refund out too, because a note would take out of
Xero's Stripe account money that never went in. That holds for an automatic
refund made before the invoice was raised as well. No email is sent. Where the
app cannot tell whether the invoice received the payment, it writes no entry
and raises the note as before ([Maintenance](../MAINTENANCE.md)).

| Field | What it means |
| --- | --- |
| `paymentIntentId` | The card payment that was refunded |
| `refundIds`, `refundedCents` | The Stripe refunds this entry records, and their total |
| `reason` | Why the invoice never received the payment: `duplicate-refund` (a duplicate payment the app refunds itself), `superseded-on-bank-transfer` (a card payment replaced by a bank transfer) or `not-on-invoice` (a payment the invoice's own payment in Xero does not include) |
| `creditNoteQueued` | Always `false` |

If the payment was recorded in Xero by hand, record its refund there by hand
too. A credit note raised for such a refund before this version is not
removed: see [Maintenance](../MAINTENANCE.md) for what to check.

### Issue-report screenshot entries (#2703)

A screenshot taken by somebody who had admin access is shown only to a Full
Admin (`INV-PRIV-021`; see [Issue Reports](issue-reports.md) ->
"Screenshots taken by an officer"). Two `privacy`-category actions record how
that went, and **neither records anything about what the picture showed**.

| Action | Written when | What it contains |
| --- | --- | --- |
| `issue_report.admin_viewed` | Every time an officer opens a report, as before | Now also a `screenshotDisposition` saying which of five things happened to the picture: `viewed` (shown to this officer), `withheld` (exists, but they are not a Full Admin), `expired` (cleared by the 30-day sweep), `deleted` (an administrator deleted it) or `none` (there never was one) |
| `issue_report.screenshot_withheld` | Each time an officer OPENS a report and is refused an admin-taken screenshot. Resolving or reopening a report is not a view and is not recorded as one, exactly as before this change | Who was refused, which report, and a fixed reason. Severity **important**, so a run of them is easy to spot |

Both are `privacy`, matching every other issue-report event. **Be clear about
what that does and does not do.** Anyone who can open Admin → Help & system → Audit Log reads
these rows in full — that screen is a support-area surface with no
per-category filter, so `privacy` withholds nothing from a support-only
officer there. What the category decides is which AI Diagnostics correlation
entry can return the row, and there `privacy` needs **Support + Membership**.
It is the right category under `INV-PRIV-012` either way, because that is where
a member-data row belongs; it is simply not a second access control on top of
the screen.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| No entries found | The active filters exclude everything | Click **Reset**, then re-apply one filter at a time |
| An old event is missing | It aged out under the retention policy (or was archived) | See the [audit retention & archive runbook](../AUDIT_RETENTION_ARCHIVE_RUNBOOK.md) |
| A row won't expand | It has no extra detail (no metadata, request, or IP) | Nothing to show — the summary row is the whole record |
| Actor shows as "System" | The event was performed by a job or deploy, not a person | Expected for cron/webhook/bootstrap activity |

## Related links

- Back to the [documentation hub](../README.md).
- Sibling monitoring guides: [System Health](health.md),
  [Stuck States](stuck-states.md), [Background Jobs](background-jobs.md).
- Reference: [audit retention & archive runbook](../AUDIT_RETENTION_ARCHIVE_RUNBOOK.md).
