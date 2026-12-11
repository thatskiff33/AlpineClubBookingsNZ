# Site Appearance & Content

Audience: Operator

## What it is

The hub for everything a visitor sees on your public website: your club's
identity, the site theme and logo, editable page and footer content, notice
banners, mountain-condition widgets, and the shared image library. Find it at
**Admin → Website → Site Appearance & Content**
(`/admin/website/appearance`). Each card opens a dedicated tool; this page is only the
launcher.

The cards are:

| Card | Opens | What it does |
| --- | --- | --- |
| **Club Identity** | `/admin/website/appearance/identity` | Club name, short name, hut-leader label, your lodge's public details, and where members' data is held (covered below). |
| **Site Style** | `/admin/website/site-style` | The public theme, brand colours, fonts, logo, and first-run style completion. See [Site Style](site-style.md). |
| **Site Content** | `/admin/website/site-content` | Shared site chrome such as the footer columns. See [Site Content](site-content.md). |
| **Page Content** | `/admin/website/page-content` | The database-backed public pages, menus, tokens, and publishing state. See [Page Content](page-content.md). |
| **Site Banners** | `/admin/website/site-banners` | Dated notice banners for public visitors and members. See [Site Banners](site-banners.md). |
| **Mountain Conditions** | `/admin/website/mountain-conditions` | The cached Whakapapa (Mt Ruapehu) conditions report; shown only when the Whakapapa conditions report module is on. See [Mountain Conditions](mountain-conditions.md). |
| **Image Manager** | `/admin/website/image-manager` | Upload and organise images used by the content editors. See [Image Manager](image-manager.md). |

Everything here is edited under the **content** permission area: you need
content **edit** access to save, and a view-only content role can read but not
change these pages.

## When you'd use it

- You've forked the platform for your own club and need to set your club name,
  colours, logo, and footer before going live.
- Your club details, affiliations, or public wording changed and the site needs
  to match.
- You want to post a temporary notice (e.g. a road closure) or refresh the
  mountain-condition widget.

## Step-by-step

### Find the right tool

1. Open **Admin → Website → Site Appearance & Content**. Pick the card for what you want
   to change.

   ![The Site Appearance & Content hub showing the seven cards: Club Identity, Site Style, Site Content, Page Content, Site Banners, Mountain Conditions, and Image Manager](../images/admin/admin-appearance.png)

### Set the club identity

1. Open the **Club Identity** card (`/admin/website/appearance/identity`).
2. Under **Club names and details**, the fields open read-only. Click **Edit**, then
   change the **Club name**, **Short name**, **Hut-leader label**,
   **Facebook URL**, **Legal name** and **Postal address**. These override the
   file configuration — leave a field blank to fall back to the configured
   default. Click **Save club identity** to save them all at once; changes
   appear across the site and in emails within a few seconds. The **Legal
   name** and **Postal address** are who a booking invoice is from when your
   club does not use Xero (see [Paying for your
   stay](../user-guide/paying-for-your-stay.md#download-your-invoice)): the
   legal name falls back to the club name, and a blank address is left off.
   Type the address one line per line. **Save club identity** stays greyed out until a value
   actually changes (extra spaces at either end don't count), and **Cancel**
   puts every field back to what was last saved without saving anything. If
   your role can view but not change club identity, a note at the top of the
   section says so and **Edit** is greyed out.

   ![The Club Identity page: the Club names and details section read-only (Club name, Short name, Hut-leader label, Facebook URL) with an Edit button, then the Lodge details form (Lodge name, Address, Travel note, Door code) and the Club Contact form](../images/admin/admin-appearance-identity.png)

3. Under **Lodge details**, edit the **Lodge name**, **Address**, **Travel
   note**, and **Door code**, then click **Save lodge details**. The lodge name
   and address appear on the public site (contact page and the `{{lodge-name}}`
   / `{{lodge-address}}` content tokens). The **door code is only shared in
   confirmation emails**, never on the public site. For a single-lodge club
   these are the lodge name, travel note, and door code that automated emails
   use — the same values the [Email Messages](email-messages.md) templates
   reference; a multi-lodge club sets them per lodge under **Setup → Lodges**
   ([Lodges](../multi-lodge/README.md)) instead.
4. Under **Where members' data is held**, click **Edit** and enter the
   **Hosting provider** (the company that runs your server and database) and
   **Where your data is held** (the country or region; name both if your
   database and backups are held in different places). Each is one line of
   plain text, at most 120 characters; leave one blank if you don't know it.
   Click **Save hosting details**. The `{{data-hosting}}` page token publishes
   these values, with wording that points members to your Privacy Officer for
   a blank one ([token catalogue](../PUBLIC_PAGE_CONTENT_TOKENS.md)). Keep them
   current — the [privacy-incident guide](privacy-incidents.md) relies on them.

## Settings reference

**Club names and details**

| Setting | What it controls | Default | Notes / constraints |
| --- | --- | --- | --- |
| Club name | The full club name shown across the site and in emails | Configured default | Blank falls back to the file config |
| Short name | The abbreviated club name (e.g. "EMC") | Configured default | Blank falls back to the file config |
| Hut-leader label | What the role is called throughout the app, in the singular (e.g. "Hut Leader") | Configured default | Renames the sidebar entry and member-facing wording. The app adds the plural itself ("Hut Leaders"), and leaves a label that already ends in "s" as typed |
| Facebook URL | The club's Facebook link used in the footer/contact | Configured default | Full URL |
| Legal name | Who a booking invoice is from, when the club's Xero module is off | The club name | Up to 200 characters. Not used while Xero is on: Xero's own invoice is the one offered |
| Postal address | The address printed under the legal name on that invoice | Blank (no address printed) | Up to 500 characters, one line per line; blank lines and spaces at either end of a line are dropped |

**Lodge details**

| Setting | What it controls | Default | Notes / constraints |
| --- | --- | --- | --- |
| Lodge name | Public lodge name (`{{lodge-name}}` token) | Configured default | Appears on the public site |
| Address | Public lodge address (`{{lodge-address}}` token) | Blank | Appears on the contact page; while it is blank the contact page shows no address block and the token renders nothing |
| Travel note | Extra travel/access note for visitors | Blank | Optional |
| Door code | The lodge door/access code | Blank | Shared **only** in confirmation emails, never public |

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| A card is missing from the hub | The feature is gated off (e.g. Mountain Conditions needs the `skifieldWhakapapa` module) | Enable the module at **Admin → Club settings → Modules** |
| Everything is read-only | Your admin role can view but not edit under the content area | Ask a full admin for content edit access |
| A changed name still shows the old value | The DB-first identity cache updates within a few seconds; a stale tab may hold the old value | Reload the page |
| A field went back to the old default | You cleared it — blank falls back to the file configuration | Re-enter the value and save |

## Related links

- Back to the [documentation hub](../README.md).
- Sub-pages: [Site Style](site-style.md), [Site Content](site-content.md),
  [Page Content](page-content.md), [Site Banners](site-banners.md),
  [Mountain Conditions](mountain-conditions.md),
  [Image Manager](image-manager.md).
- Reference: the [`CONFIGURATION.md`](../../CONFIGURATION.md) file config that
  club identity overrides, and the public content tokens in
  [`PUBLIC_PAGE_CONTENT_TOKENS.md`](../PUBLIC_PAGE_CONTENT_TOKENS.md).
