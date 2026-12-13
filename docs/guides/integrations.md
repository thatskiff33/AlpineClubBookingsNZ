# Integrations

Audience: Operator

## What it is

The hub for connected external services used by accounting and other
provider-backed workflows. It holds a card per integration — **Xero Setup**,
**Stripe Setup** (`/admin/settings/stripe/setup`), **Google Sign-in Setup**
(`/admin/settings/google/setup`), **Google Analytics**, **Backup
Setup**, **AI help assistant**, **Video Meetings Setup** and **Alpine Central
Server Setup**. Most cards open that provider's own setup page and carry its
name from the admin page registry, the name admin search shows; **Google
Analytics** opens its settings in place, on the hub. Find it at **Admin → Club settings → Integrations** (`/admin/settings/integrations`).

> **The hub itself is not feature-gated (#2216).** `/admin/settings/integrations` is
> deliberately *not* listed under any module flag in
> `src/config/feature-routes.ts`, so the hub renders whenever any integration
> module is on. Each card is feature- and permission-filtered individually by
> `AdminHubPage`, and every destination keeps its own gate — so the hub simply
> shows whichever integrations are enabled for the current admin. In particular
> the **Xero Setup** card (and the `/admin/finance/xero/*` routes behind it) stays gated
> by the `xeroIntegration` module: with Xero off the card is absent but the hub —
> and the other cards / their back-links to it — remain reachable. The
> demo/staging seed leaves Xero **off** (the `xeroIntegration` module defaults
> off), so the documentation screenshot harness captures the hub without its Xero
> card; this guide describes the Xero flow in prose. Enable the Xero integration
> module to reach the live Xero Setup page.

## When you'd use it

- You're connecting the club's Xero organisation for the first time.
- You need to re-authorise or reconfigure the Xero connection or its accounting
  mappings.
- You're setting up Google Analytics, or changing whether visitors are asked
  before it runs.
- You're checking which provider integrations are available to enable.

## Step-by-step

### Open Xero setup

1. Enable the **Xero integration** module on [Modules](modules.md) (the Xero
   Setup card and the `/admin/finance/xero/*` routes stay hidden until it is on; the
   Integrations hub itself remains reachable regardless).
2. Go to **Admin → Club settings → Integrations**. With Xero enabled the
   hub shows the **Xero Setup** card.
3. Open **Xero Setup** (`/admin/finance/xero/setup`) to connect Xero and configure the
   accounting settings finance workflows rely on. The connection, sync,
   reconciliation ledger, and records browser are documented in the
   [Xero Sync](xero.md) guide and [`xero/ARCHITECTURE.md`](../xero/ARCHITECTURE.md).

### Set up Google Analytics

**This is a required step after upgrading to the release that carries #2573.** The
GA4 measurement id used to be a deployment environment variable
(`NEXT_PUBLIC_GA_MEASUREMENT_ID`). It is now club configuration held in the
database, nothing reads the environment variable any more, and its old value is
**not** copied across. So analytics stops at that deploy and stays off until an
admin completes the steps below. No restart or redeploy is needed.

1. Enable the **Google Analytics** module on [Modules](modules.md). With the
   module off there is no card, no configuration API, and no tag on the website.
2. Go to **Admin → Club settings → Integrations** and open **Set up
   Google Analytics** on the Google Analytics card.
3. Select **Edit**, then paste your **GA4 measurement id**. It looks like
   `G-ABCDE12345` and is in Google Analytics: open its own **Admin** menu, then **Data streams →
   your web stream**. A Google Tag Manager container id (`GTM-…`) or a Universal
   Analytics property id (`UA-…`) will not work.
4. Choose the **visitor consent banner** mode:
   - **Show the consent banner (recommended).** Nothing at all is sent to Google
     — no tag, no request, no cookieless ping, no consent signal — until a
     visitor selects **Accept**. Declining or dismissing the banner leaves
     analytics off.
   - **Do not show the consent banner.** Analytics loads automatically on
     eligible public pages without asking first. Visitors who previously declined
     start being measured again, and can only opt out afterwards. The setup screen
     warns you about this before you save it.
5. Edit the **banner message** if you want different wording. It is plain text;
   HTML and Markdown are shown literally. The **Accept** and **Decline** button
   labels are set by the application.
6. Select **Save**. The status chip on the card then reads **Configured with
   consent banner** or **Configured without consent banner**.
7. **Required, and do not skip it.** In Google Analytics, open its own **Admin** menu,
   then **Data streams → your web stream → Enhanced measurement**, and switch **Page changes
   based on browser history events** off. This is not a tidiness step: left on,
   Google reports addresses this application deliberately keeps from it.

   This application chooses which addresses analytics may see — never an admin
   page, a signed-in member or dashboard page, and nothing carrying a token, PIN
   or personal identifier — and it sends one page view per eligible address
   itself, stripped of anything after a `?` or a `#`. That Google option bypasses
   both choices, because it works by watching the browser's own address changes
   rather than by asking the application. So when a visitor moves from a public
   page to an excluded one — selecting **Log In** in the website header, say —
   Google records a page view for that address, and it may carry the address as
   the browser has it rather than the stripped one this application sends.
   Ordinary pages are also counted twice, which is the part you would notice; the
   disclosure is the part that matters. The option is Google's and is on by
   default for a new stream; nothing in this application can change it.

Two things the application deliberately does not do: it never claims a consent
mode is legally compliant, and it does not decide your privacy disclosures for
you. Whichever mode you pick, your privacy policy should say that the club uses
Google Analytics — the setup screen warns you if no privacy policy page is
published, and links you to [Website pages](page-content.md). Publishing that page
also matters to the visitor: while it is published, the consent banner and the
public **Analytics preferences** panel link it, so somebody deciding whether to
allow analytics can read the policy first. While it is not, they show no link
rather than one to a missing page.

**Ask visitors to choose again** is a separate action on the same screen, offered
only while the banner is on. It clears every visitor's stored banner choice so
they are asked again, and it is audit logged. Ordinary wording edits never do
this, so fixing a typo does not reset anybody's choice.

Where analytics runs is fixed by the application and cannot be configured: the
public website only. It never runs on admin pages, on signed-in member pages, or
on any address carrying a token, PIN or personal identifier, and the addresses it
reports carry no query strings or fragments.

The public **booking-request** and **school-booking** pages
(`/booking-requests`, `/school-bookings`) are also excluded, on purpose. They
carry no token or PIN in their address, so the general rule above would not catch
them, but they are where an anonymous visitor types the most personal information,
so they are served per request and analytics does not load on them. If you embed
the `{{booking-requests}}` or `{{school-bookings}}` form on a page of your own
instead, that page keeps its own analytics posture — so the dedicated
`/booking-requests` and `/school-bookings` pages are the analytics-free entry
points, and an ordinary page you drop the form onto is not.

### Connect to the Alpine Central Server

The Alpine Central Server (ServerNZ) is a shared hub that clubs use to keep one
another's contact details current. Instead of every club retyping every other
club's booking officer by hand, each club maintains its own entry and the hub
distributes it.

Changing the server address clears the previous server's API key and answers
in the same save. A sync running at that moment either uses the previous
connection together or waits for the change; it cannot send the old key to
the new address. Enter a key issued by the new server before syncing again.
The same save clears every sync position and the previous server's push
secret (replacing the API key clears the push secret too), so this site
registers with the new server for pushes as soon as the new key is saved
(step 4 below), or at the next sync if that could not. Pushes and free-beds
questions signed with the old secret stop being accepted within 45 seconds
(the time another running copy of the site may still hold it in memory). A
download, upload, message-board sync or push registration still running
against the old connection writes nothing more from it; lodges and posts it
had already brought over stay. **Save key** stays off while the address box
holds an address you have not saved: save the address first. A key saved
from a page that still shows the old address is refused with "The central
server address was changed after this page was loaded": reload the page,
check the address, and enter the key again.

**Connecting a new site.** The setup page's server address is pre-filled from
the deployment's `SERVERNZ_DEFAULT_BASE_URL` while nothing is saved, and says
so; press **Save** to use it (nothing is contacted before then). Then **Request
a Connection**: register on the central server, copy the API key it shows you
once, paste it into the API key field, Save, and Download. The key starts
working once the central server's administrator approves the connection.

**Read this before you turn it on.** This is the one integration that sends data
*out* of your club. When you enable a shared item, everything recorded on **your
own lodge's** entry in the **Other lodges** panel is uploaded to the central
server and redistributed to every other connected club, where it appears on
those clubs' pages. That is the lodge's name, location and bed count; its
**booking officer's name, email and phone**; and the lodge details added
alongside them — the non-member booking page URL, double and single beds, the
minutes' walk in, room or dormitory, cancellation period, the winter and summer
season start and end dates, the eleven yes/no facilities (requires a lodge custodian,
free wifi, quiet room, drying room, shared kitchen, wheelchair accessible,
breakfast / lunch / dinner included, ski workshop area, games room), the eight
**non-member rates** (winter and summer, per person per night, for the Infant,
Child, Youth and Adult age groups, each club's own age tiers), which also appear on the central server's public lodge
search, and the list of amenities with their descriptions. The booking-officer email is the committee **role's** shared
address (for example `bookings@yourclub.nz`), never a member's personal one,
and a member's phone number is shared **only** if your club already publishes it
on your own committee page. Once the central server is on a release that
withholds it, it keeps the phone number for its operator and **does not pass it
on to other clubs**; this site, for its part, never stores another club's
officer phone from a download (a number an older server still sends is dropped,
and a number an earlier download stored is cleared when that lodge is next
downloaded) and never shows any booking officer's phone number in the Other
lodges list (your own lodge's is in its edit popup). No other member data is
sent. Everything in the panel is plain
lodge description except the booking officer's contact details, so those are
what to check before you enable the item.

**Which lodge is "your own" is decided on the central server**, where its
operator maps one or more lodge names to the connection your site uses. The
server sends that list with every download, this site records it, and from then
on only those lodges are uploaded and only those can be edited in the Other
lodges panel. Until the first download records the list, the panel is
read-only and nothing is uploaded. A server
that does not send the list leaves the recorded one as it was, and so does a
server that sends a list this site cannot accept (too many names, or a name
longer than a lodge name may be): the lodges still download and the sync
continues, with a warning in the log. If the recorded list itself can no longer
be read, the upload and the booking-officer sync below send and write
**nothing** until the next download rewrites it, rather than falling back to
treating every entry as yours. The list is forgotten when you disconnect,
replace the API key or change the server address, because it belonged to that
connection.

**The central server can ask how many beds are free at your own lodge.** Its
public lodge search lets non-members choose dates and a party size, see which
lodges have room, and come to your site to book. For a lodge your club owns it
asks this site directly, at search time, and is told the **free beds on each
night** it asks about (up to 30 nights), and the fewest of them, exactly as the
member calendar counts them (a night the whole lodge is booked or held reads
as full). Its bed planner shows them night by night. Nothing else is sent: no
guest, member, booking or hold, only the counts the member calendar shows. The
server proves each question is genuine with the same signing secret it uses
for the message board, so this only works once this site has registered for
the message board's pushes: the **Message board** module is on (see
[Modules](modules.md#settings-reference)) and the site's own address is
`https://`, then saving the API key, or failing that the next sync, registers
it. Until then the search shows "beds
available unknown". It also answers nothing while **Other
lodges** sharing is off. The server names the lodge by its **permanent central
id**, and your site answers for the local lodge linked to it under **Admin →
Lodge → Lodges → Configure → Central lodge** (see [Lodges](lodges.md#configure-a-lodge)).
**Every club saves that link, even a club with one lodge**: a lodge with no saved
link answers nothing, so the search shows its free beds as unknown. A club with
one active lodge that owns one central lodge finds it already chosen when it
clicks **Edit** there, and **Save** links it. Since server API 2.2 each download also records
the owned lodges' ids beside their names, and they are forgotten with the list.

The same list decides which entries your **Booking Officer** committee role is
written into: when a member takes or leaves that role, the officer's name,
role email and (if published) phone are written into the lodge entries the
central server names as yours, matched only by their ids. Until a **Download**
has recorded that list, the sync writes nothing and logs why it skipped.
Disconnecting, replacing the API key or changing the server address clears the
list, so the sync again writes nothing until the next **Download** records it.
Another club's lodge of the same name is never treated as yours.

Only one sync with the central server runs at a time, across every copy of
the site: the nightly job, the **Upload** button and the **Download** button
share one claim. Pressing a button while another sync is running sends nothing
and says "Another sync with the Alpine Central Server is running … Try again in
a minute"; nothing is lost, and the running sync carries on. If a sync was cut
off part-way (a restart), the buttons may say so for up to 15 minutes, until
the claim is released as stale.

An edit
saved in the Other lodges popup is checked against the list recorded at that
moment, so a download that changes the list while the popup is open can turn a
Save into a refusal; reloading the page shows the current state.

Downloading works the other way round: the central server's copy of every
club's entry replaces yours, field by field and amenity list as a whole, unless
your own copy was edited more recently — then yours is kept and sent up on the
next upload. A field the server does not send is left exactly as you had it.
Season start and end dates travel as calendar dates and are never shifted by time zone. The central server (API 2.6) skips an upload whose winter and summer seasons would share a day; this site refuses such dates at **Save** first.

**Lodges are matched by the central server's permanent lodge id**, not by
name, so a lodge renamed there is renamed here in place: its bookings and
booking requests stay attached to it. Your own lodge keeps the name you give it
here; a download never renames it, and an upload sends your new name with the
id so the server renames its lodge (server API 2.3). The first download after
this site is upgraded asks for the whole registry once and matches every lodge
by name, which fills in the ids; after that downloads are incremental again.
A name that two lodges on the central server share matches **neither** of
them, even when one is yours: a lodge here with that name could be either, and
matching the wrong one would move the bookings that name it onto a different
lodge. Both arrive as new lodges, and the old one is marked **Not found on the
Alpine Central Server**, for you to check its bookings and **Hide** it.

- **A new name another lodge here already has** is simply taken: two lodges may
  share a name (server API 2.5). A lodge the central server sends without its
  id, whose name several lodges here share, is not added, because there is no
  telling which it is; the **Download** message names it.
- **A lodge the central server does not list.** Until a full download has
  finished, every download asks for the whole registry (so one that fails
  part-way is simply repeated). After it, a lodge that never got an id is one
  the server did not list, usually a duplicate left behind by a rename before
  this change, or a lodge deleted there. The Other lodges panel marks it **Not
  found on the Alpine Central Server**, with how many bookings and booking
  requests still refer to it, so you can decide what to do. Its **Hide**
  button (lodge edit rights; audited, after a confirmation) hides it the same
  way a deleted lodge is hidden (below). A lodge the server still lists cannot
  be hidden here.
- **A lodge deleted on the central server** (server API 2.4) is **hidden**
  here on the next download, never removed: it leaves the Other lodges list,
  the booking-request form and the visiting-club rate picker, and stays on
  every booking and booking request that already names it, so they read as
  they did. The **Download** message names it. Any of your lodges linked to it
  under **Central lodge** is unlinked, and the download writes one audit record
  naming what it hid. A server that sends no deletions hides nothing here.
  Hiding is not undone.
- **Two lodges may share a name** (server API 2.5). The central id is what
  tells them apart: which lodge is yours is decided by its id, so renaming it
  here keeps it yours, and a lodge of another club with the same name is never
  merged into it. Where a lodge is chosen from a list (the booking-request
  form, the visiting-club rate picker and **Central lodge**), two lodges of the
  same name show their location too, for example "Ruapehu Lodge (Whakapapa)".
  Your lodge is uploaded only once a **Download** has linked it to the central
  server, so it always goes up under its id. A hidden lodge keeps
  its name for the bookings that name it, and never stops a live lodge of the
  same name from arriving or being renamed to it. On a site
  upgrading straight to this release, a lodge the server deleted before this
  site was matched to its ids shows as **Not found on the Alpine Central
  Server** rather than being hidden automatically; **Hide** it by hand.
- **A new central server address or API key** makes the next download fetch
  the whole registry again. A lodge whose id that server does not list is
  matched by name and takes the id it does list. An id still not listed after
  that download is forgotten, so your own lodge is neither uploaded nor
  editable until a later download links it again, and another club's is
  marked **Not found**. A download that was running while
  the address or key changed records nothing. The upload watermark and download
  cursor are cleared too, along with the shared-feed sync position and failed
  change tracking, so the first upload after relinking sends all your
  owned lodges. An upload already in flight cannot advance the new connection's
  watermark.
- **Your lodge's name is yours.** If the central server's administrator renames
  your own lodge, this site keeps the name you gave it, and your next upload
  of that lodge sets it back on the server.

1. Enable the **Alpine Central Server** module on [Modules](modules.md). With the
   module off the setup page is not reachable and the nightly sync does not run,
   so this is your off switch as well as your on switch.
2. Ask the central server's operator for a connection. They issue you an API key.
3. Open **Admin → Club settings → Alpine Central Server Setup** and enter the server address.
   It must be an `https://` address on the public internet — the API key travels
   to it as a bearer token, so a plain `http://` address, or an internal one, is
   refused. **Changing the address clears the stored key**, because a key issued
   by one server means nothing to another.
4. Paste the API key and save. It is stored encrypted and never shown again.
   Saving it also registers this site's address with the central server, and
   the page says how that went: registered; the address is not `https://`, so
   the server cannot reach this site (shared posts still arrive by polling, but
   the central lodge search cannot ask about free beds); the central server has
   not approved your connection yet (this site registers itself every 3 hours
   until it is approved, so come back afterwards); no server address is saved
   yet; syncing is paused because the server runs a different software
   version; or it could not be reached (tried again every 3 hours).
   If this site moves to a new name or port (`NEXTAUTH_URL` on another
   origin), **save the API key again** on this page: that registers the new
   address, so the central server stops pushing to, and asking free beds of,
   the old one. The 3-hourly pass does not do this by itself, because a
   staging or restored copy of the database looks the same as a moved site and
   must not take over production's registration; it logs a warning instead. A
   site connected before this check existed has no address kept to compare:
   save the key again after moving it too.
5. With **Other Clubs details** enabled, the same save then downloads the
   distributed set — which also tells this site which lodge is yours and turns
   on **Edit my Lodge** in the Other lodges panel — and links your lodges to
   the ones the central server lists as yours (the **Central lodge** link).
   A **Link your lodges** dialog gives each of your lodges a choice of the
   central server's lodges or **Not linked**; a central lodge chosen for one
   lodge cannot be chosen for another. Current links are preselected, and with
   one active lodge and one listed for you that pair is preselected too.
   Nothing is linked until you press **Save links**, which saves them all —
   every club links explicitly, a one-lodge club included. If the server lists
   no lodge for you yet, or every lodge it lists is already linked, the page
   says so instead. With the item disabled, enable it and press **Download**,
   then link each lodge from its **Central lodge** card.
6. Saving a change to **Edit my Lodge** uploads your lodge to the central
   server straight away, when you also hold Finance edit (the **Upload**
   button's permission), and the panel says whether the server accepted it; the
   nightly sync sends anything that was not. A save that changes nothing sends
   nothing. **Upload** pushes it by hand. **View all lodge
   details**, under Other Clubs details on the setup page, opens the Lodges
   page.

After that a nightly job at 3am syncs both directions on its own. It only sends
your own lodge's entry, and only when it changed since last time, and only
writes downloaded entries that genuinely differ, so a quiet night costs almost
nothing.

**The two sides must be on the same software version, and the page says
whether they are.** The central server publishes one version number for
everything it shares — the Other Clubs registry, the message board and the
push registration — and this site is built for one particular number. The
setup page shows both, beside the address and the key, under **Server
software version** ("This site is built for server version 2.3 · Server:
2.3"): it asks the server once each time you open the page, and again after
you save a key or an address. With no API key stored nothing is asked and the
server's number reads **0**, which is not a mismatch.

While the two numbers differ — even by the second part, `2.1` against `2.0` —
**all syncing with the central server is paused, in both directions**: the
nightly Other Clubs sync, the **Upload** and **Download** buttons (which answer
with the two numbers), sharing and withdrawing board posts, the message-board
pull, push registration, and the central server's own pushes (which are still
accepted and answered, but not acted on). Nothing is sent or received until the
versions match. The page carries one message naming both numbers, the Other
lodges panel on **Lodges** says the list may be out of date, the
[Admin Dashboard](dashboard.md) shows an **Alpine Server Out of Sync** card,
counted on the **Club settings** entry in the admin menu, linking back to this page,
and the
[Daily digest](notification-recipients.md) carries a *Central server version*
entry every day until the two match — to the digest's own readers and to
everyone with Lodge Operations edit access. A central server from before
version checks (it answers the version question with "not found") counts as a
different version, so the pause applies to it too.

Upgrade whichever side is behind. Syncing then **resumes on its own**: the
nightly job asks the version first, records the new answer and carries on, and
so does the next Upload, share or pull — there is nothing to reset and no
button to press. A check that could not reach the server (a network blip, a
rejected key) does **not** pause anything: the page says *Could not check* with
the last known number, and the last answer stands. A key with no server address
saved is told so rather than reported as a failed check. The last answer is
forgotten when you remove or replace the API key or change the server address,
because it belonged to that connection. The page re-asks the server at most
once a minute; within that minute it shows the answer already recorded.

The central server refuses a transfer for the same reason from its side, and
this site reads that refusal as the same pause: the server's number is
recorded and shown, and a board post whose share was refused this way simply
waits — it is not counted as a failed attempt and is never given up on.

**Upgrade the central server before this site** where you can. Besides the
version pause above, the upload sends every field your lodge's entry holds,
and a central server from before the version checks refuses an upload that
names a field it does not know: pressing **Upload** shows **Central server
error: Invalid upload payload**, and the nightly pass logs the same failure. In
the nightly pass the upload runs first, so while the upload is failing that
night's **download is skipped too** — the registry stops moving in both
directions until the central server's operator upgrades it, after which the next
upload and download go through unchanged with nothing to reset. Downloading from
a central server that has not yet gained a field is harmless the other way
round: a field the server does not send is left as you had it.

Each download deliberately re-asks the server for a small window of time it has
already covered — currently the last minute before where it got to. That looks
like wasted work and is not: two changes made at the central server at almost
the same moment do not always become visible in the order they were stamped, so
without that overlap a club's entry can be stepped over and stay stale
indefinitely while the sync keeps reporting success. The repeated entries are
recognised as unchanged and written nowhere, and an entry your club edited more
recently is never overwritten by the older copy the overlap re-offers.

This protection depends on the central server marking its place with a
timestamp, which is what the Alpine Central Server does. A server that marks its
place with a reference of its own — an id or a token this club's site cannot
read as a time — gets no overlap, because there is no way to ask for "a minute
before" a reference. Nothing breaks and the download is unaffected; only the
protection above is absent. You will not see the difference in the download
summary, so if you need to know which case you are in, the application log says
so on every download where the overlap is not applied.

The [message board](message-board.md#how-posts-travel-for-the-technically-curious)
mirror — the pull that brings other clubs' shared posts onto your board — uses
the same re-ask, from the same one-minute setting, for the same reason. It is
one setting in one place, so the two cannot drift apart.

One limit comes with the re-ask, for both pulls. Because the remembered
position only ever moves forward, a central server whose clock has gone
**backwards** — restored from a backup, or with its time set back — is not
followed: your position stays ahead of everything it now says, and entries or
posts it stamps in the meantime are not fetched until its clock catches up
with where you got to. There is no button for this. Resetting the position
means an operator clearing the stored value in the database by hand
(`otherLodgesCursor` for the download, `commsCursorSince` and
`commsCursorSinceId` for the mirror, on the `ServerNzSettings` row), after
which the next pull starts again from the beginning.

**Who can do what.** Enabling an item and running a sync needs finance **edit**.
The server address and the API key additionally need **Full Admin**, because
between them they decide where a credential is sent.

## Settings reference

| Card | What it opens | Requires |
| --- | --- | --- |
| Xero Setup | The Xero connection and accounting configuration (`/admin/finance/xero/setup`) | The `xeroIntegration` module; Xero OAuth credentials and tenant tokens configured server-side |
| Google Analytics | Its settings in place on the hub: GA4 measurement id, consent-banner mode, banner wording, and **Ask visitors to choose again** | The `analytics` module; finance **view** to see the status, finance **edit** to change anything |
| Alpine Central Server Setup | The ServerNZ connection and shared-data setup (`/admin/settings/alpine-server/setup`), including the **Server software version** check that pauses syncing while the two sides differ | The `alpineCentralServer` module; finance **view** to see the versions, finance **edit** to enable an item or run a sync, **Full Admin** for the server address and API key |
| Video Meetings Setup | The MiroTalk meeting server, join-link behaviour and host sign-in (`/admin/settings/video-meetings/setup`) | Finance **view** to read where every value comes from, **Full Admin** to change any of it — including the three host sign-in secrets. See [Calendar and meetings](calendar.md) |
| Backup Setup | The guided backup setup wizard (`/admin/system/backups/setup`): S3 credentials, destination, nightly schedule, and a verification run | Support view; the S3 credentials and destination writes require Full Admin. See [Database Backups](backups.md) |

Integrations is a **support**/**finance** area hub; the Xero credentials
themselves are configured outside this table (see [`CONFIGURATION.md`](../../CONFIGURATION.md)
and [`DEPLOYMENT.md`](../../DEPLOYMENT.md)).

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| No **Xero Setup** card on the Integrations hub | The `xeroIntegration` module is off (the hub still renders; only its Xero card is hidden) | Enable it on [Modules](modules.md) |
| `/admin/settings/integrations` shows a 404 | No integration surfaces are reachable at all, or the admin layout gate blocks you | Confirm you have an integration/finance/support area role; the hub itself is not module-gated (#2216) |
| Xero Setup won't connect | Xero OAuth credentials/tenant tokens aren't configured server-side | Configure them per [`CONFIGURATION.md`](../../CONFIGURATION.md); see [`xero/ARCHITECTURE.md`](../xero/ARCHITECTURE.md) |
| Analytics stopped working after an upgrade | Expected: `NEXT_PUBLIC_GA_MEASUREMENT_ID` no longer works and its value was not copied over (#2573) | Re-enter the measurement id on the Google Analytics card, then remove the environment variable |
| No **Google Analytics** card on the hub | The `analytics` module is off | Enable it on [Modules](modules.md) |
| The card reads **Invalid or incomplete configuration** | The stored measurement id is not a GA4 id — usually a restored database or a hand-edited row | Open the card, select Edit, and re-enter an id in the form `G-ABCDE12345` |
| The card reads **Setup required** and no tag appears | No measurement id is saved. Analytics fails closed: no id, an invalid id, or a database read failure all mean no analytics | Enter and save the measurement id |
| Analytics reports no page views for one page | Its address is not analytics-eligible — an unhyphenated identifier-shaped slug, or a word the policy treats as credential-flavoured | Rename the page to a hyphenated word slug; the exclusion is deliberate and not configurable |
| The **Analytics preferences** link is missing from the website footer | The module is off, or no valid measurement id is saved | Complete the setup; the link appears in both banner modes once configured |
| **Upload** fails with **Central server error: Invalid upload payload**, and the nightly sync reports the same | The central server is on an older release than this site and does not know the lodge details or amenities this site sends; while the upload fails, the nightly pass skips that night's download as well | Ask the central server's operator to upgrade it; the next upload and download then go through with nothing to reset |

## Related links

- Back to the [documentation hub](../README.md).
- Sibling guides: [Modules](modules.md), [Setup](setup.md),
  [Xero Sync](xero.md), [Internet Banking](internet-banking.md).
- Reference: [`xero/ARCHITECTURE.md`](../xero/ARCHITECTURE.md),
  [`CONFIGURATION.md`](../../CONFIGURATION.md), and [`DEPLOYMENT.md`](../../DEPLOYMENT.md).
