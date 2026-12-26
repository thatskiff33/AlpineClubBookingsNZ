# Fees

Audience: Operator

## What it is

The consolidated fee console: **hut nightly fees**, **joining fees**, **annual
membership fees**, and **subscription category fees** in one place, plus the
**family billing members** panel. Hut fees are edited by bookings admins; the
other fee sections and the family billing panel by finance admins — you may be
able to edit one group and only view the other. Find it at **Admin → Fees & booking rules → Fees** (`/admin/rules/fees`). The old `/admin/fee-configuration` route redirects here.

Fees is unusual: you can open it with **either** bookings **or** finance view
access, and each section self-gates its own editing. All amounts are stored as
**integer cents** (entered as a plain number such as `45.00`); effective dates and season windows are NZ
date-only.

## When you'd use it

- You are setting nightly hut rates for a season, per membership type and age
  tier.
- You are configuring the one-off joining fee or the annual membership fee for a
  membership type.
- You are setting a flat subscription rate for a billing category — e.g. a
  "Couple" or "2 Adults + 2+ Children" tier that bills a group of members one
  fee regardless of their individual membership types. See [Subscription
  Categories](subscription-categories.md) for assigning members to one.
- You need to name the invoice recipient (billing member) for each family.

## Step-by-step

### Set hut nightly fees

1. Go to **Admin → Fees & booking rules → Fees**. The **Hut fees** section lists each season
   with its per-type, per-age-tier nightly rates.

   ![Fees console: Hut fees seasons with per-age-tier rates, plus the Joining fees, Annual membership fees, and Family billing members sections](../images/admin/admin-fees.png)

   Seasons are listed **in date order, earliest first**, so the list reads as
   the schedule actually runs. *The screenshot above was captured before that
   ordering, before the gap warnings and before the **New season from this**
   button described below, so it shows none of them; it will be refreshed with
   the next capture run.*

2. Click **Add season** (or **Edit** on a season) to set the **Season Name**,
   **Type** (Winter/Summer), **Start/End Date**, and the **Nightly Rates** for each
   membership type and age tier, then **Create Season** / **Update Season**. Season
   *windows* can also be adjusted on the [Seasons](seasons.md) page.

   **An empty rate box means there is no rate for that cell, not a rate of
   zero.** Leaving one blank, or clearing one you had set, leaves that membership
   type unpriced for the season — a booking that needs it is refused rather than
   charged nothing — and the season is then flagged below. If you really do want
   a cell to cost nothing, type `0.00`; it is kept and shown as `0.00`. At least
   one rate is required, so a season with every box empty is refused.

3. Watch for **Missing nightly rates**. A season that cannot price every guest
   is flagged in three places: a count above the season list, a **Missing rates**
   badge on the season, and a panel inside it naming each membership type and the
   age tiers it has no rate for. A booking that needs one of those rates is
   refused until you set it — nothing is priced at zero, and no other membership
   type's rate is used instead. It is most often a membership type added after
   the season was created, so it needs its rates filled in on every season.

   Only seasons that are active or have not yet ended are flagged — a season
   whose last night is today counts all day — and only membership types that
   carry their own rates. A type that prices from the Non-Member rates, or one
   that cannot book the lodge, is never flagged, because a rate set for it would
   never be read. A tier a club does not run is never asked for either. An
   archived membership type is left alone, with two exceptions: the built-in
   **Non-Member** and **Full** types keep pricing whatever you do to them on the
   [Membership types](membership-types.md) page — archive one, or change its
   booking behaviour, and bookings still price from its rates — so they stay in
   the grid and in the warning and can still be given
   rates. Where a type prices from a single flat all-ages rate, that
   amount is shown against every tier, marked *(flat rate)*, because that is what
   the club actually charges.

4. **Set up next year's season from this year's** with **New season from this**
   on a season card. It opens a **new** season pre-filled with that season's
   type, its Active setting, its flat whole-lodge rate, and every nightly rate
   exactly as it stands — so a club that runs the same shape of winter each year
   sets its rates once.

   Three things to expect:

   - **The season you clicked is not touched.** This makes a new season; it
     never edits or overwrites the one it copied from.
   - **You still have to give it a name and its own dates.** Those are
     deliberately left blank, and the usual checks apply when you save.
   - **Blank rates stay blank.** A cell the original season had no rate for
     arrives empty, not as `0.00` — so the new season starts with the same
     honest gap, flagged in the same way, rather than quietly charging those
     guests nothing. A rate deliberately set to `0.00` is carried across as
     `0.00`.

   Change whatever needs to differ — this year's prices, the dates, the type —
   then **Create Season**.

5. **Watch for gaps in the schedule.** A season prices every night from its
   start date to its end date, including both, so seasons run straight on from
   each other when the next one starts the day after the last one ends. Any
   nights left over are listed where they fall, between the seasons either side
   of them, with a count above the list — and a booking for one of those nights
   is refused, because nothing prices it.

   The screen only tells you; it never fills a gap in, charges zero, or borrows
   a neighbouring season's rates. A deactivated season does not count as cover.
   The [Seasons](seasons.md) guide covers this in full — including why a newly
   set-up club sees one of these warnings before it has configured anything —
   and either screen can close the gap.

6. Optionally set a **Flat whole-lodge night rate** for the season — a single
   price per night for the whole building, regardless of how many people come.
   Leave it blank to keep pricing whole-lodge bookings per guest. When it is set,
   a booking officer approving a member's whole-lodge request can choose, on that
   one approval, to **price as whole lodge**: the booking is charged this rate per
   night instead of per guest (a stay that crosses a season boundary is charged
   each night at that night's season rate). The officer's manual total override
   still wins over both, and the toggle only appears when a flat rate covers the
   stay. See [Booking requests](booking-requests.md) for the approval flow.
7. **Other clubs see your Non-Member rates.** While your lodge's **Rates and
   season dates from the Fees page** switch is on (the default; NZD clubs only), saving or
   removing a season here also updates your lodge's non-member rates and
   season dates in the Other lodges list, and they are shared with other clubs
   through the Alpine Central Server at the next upload. See
   [Lodges](lodges.md#edit-your-own-lodges-details).

### Set joining fees

1. In **Joining fees**, click **Edit**, then add a row per membership type and age
   tier: **Membership type**, **Age tier** (or "Flat (all ages)"), **Amount
   (NZD)**, and an **Effective from** (and optional **Effective to**). A type with
   no rows raises no joining fee.

### Set annual membership fees

1. In **Annual membership fees**, click **Edit**, then per membership type set the
   **Annual amount (NZD)**, **Billing basis** (Per member, Per family, or No
   invoice), **Proration** (Full annual fee, or Remaining months incl. decision
   month), and the effective dates.
2. Each fee is split into **invoice-line components** — each becomes its own
   GST-inclusive Xero invoice line, optionally coded to its own account/item and
   with its own proration flag. The components must sum exactly to the fee amount.
   - **Account** and **Item** are dropdowns backed by the live Xero chart of
     accounts and item list: Account lists only active income (revenue) accounts,
     Item lists only sales-invoice items. Leave a field empty to use the resolved
     default — the picker shows it (e.g. "Default: 203 — Subscriptions Income",
     or "Default: no item" for items). If Xero is disconnected the editor shows an
     amber notice and lets you type account/item codes by hand, so a save is never
     blocked.
   - The per-component **Prorate** opt-in only appears when the fee's **Proration**
     is set to *Remaining months*. A *Full annual fee* charges every component in
     full, so saved fees display the fee-level rule and never label a component
     "prorated" when the rule is *Full annual fee*.

### Set subscription category fees

1. In **Subscription category fees**, click **Edit**, then per subscription
   category (created on the [Subscription Categories](subscription-categories.md)
   page) set the **Amount (NZD)**, **Proration** (Full annual fee, or Remaining
   months incl. decision month), and the effective dates. Unlike annual
   membership fees, a category fee has no age tier and no billing-basis choice —
   it is always one flat amount for the group of members sharing that category.
2. Like annual fees, each category fee is split into **invoice-line
   components** that must sum exactly to the fee amount, with the same
   Account/Item pickers and the same per-component **Prorate** opt-in under
   *Remaining months* proration.
3. The built-in **Individual** category is a routing signal, not a priced
   category — a member with no category assigned (the default) bills exactly
   as they always have, under their membership type's own fee. Setting a fee
   for **Individual** itself here is possible but has no effect: nothing ever
   routes a member to it, so it is never read.

### Set family billing members

1. If the club bills families via a billing member, the **Family billing members**
   panel lists each family. Click **Edit** and choose the explicit **Billing
   member** (invoice recipient) for each family — the login holder and family admin
   are **never inferred**. A family with no billing member is omitted from invoice
   generation and flagged.

## Settings reference

| Section | Key fields | Notes / constraints |
| --- | --- | --- |
| Hut fees | Season Name, Type, Start/End Date, per-type/per-tier nightly rate, flat whole-lodge night rate (optional), Active | Bookings edit; rates entered as a plain number such as `45.00`, stored as cents; NZ date-only; a blank flat whole-lodge rate keeps whole-lodge bookings priced per guest; a season missing a required rate is flagged before a booking reaches it; seasons are listed in date order and nights no active season covers are flagged; **New season from this** starts a new season from an existing one's rates and never changes the one it copied |
| Joining fees | Membership type, Age tier (or Flat), Amount, Effective from/to | Finance edit; per membership type + age tier |
| Annual membership fees | Annual amount, Billing basis, Proration, Effective from/to, invoice-line components | Finance edit; GST-inclusive integer cents; components must sum to the total; effective ranges may not overlap for one type |
| Subscription category fees | Subscription category, Amount, Proration, Effective from/to, invoice-line components | Finance edit; no age tier or billing-basis field — always one flat amount per category; components must sum to the total; the built-in Individual category's fee, if set, is never read |
| Family billing members | Billing member per family | Finance edit; only in "bill families via a billing member" mode; recipient never inferred |

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| "You don't have permission to view this section" on Hut fees | You have finance access but not bookings | Ask a bookings admin — hut fees are managed by bookings admins |
| "You don't have permission to view this section" on joining/annual fees | You have bookings access but not finance | Ask a finance admin — those are managed by finance admins |
| A section is read-only | You have view but not edit for that area | Ask an admin with edit access for that area (bookings for hut fees, finance for the rest) |
| An annual-fee save is rejected | The invoice-line components do not sum to the fee total, or effective ranges overlap | Reconcile the components to the total; make effective ranges non-overlapping |
| A subscription category fee save is rejected | The invoice-line components do not sum to the fee amount, or effective ranges for that category overlap | Reconcile the components to the amount; make effective ranges non-overlapping |
| "No subscription categories yet" in the category fee section | No custom categories have been created | Create one on [Subscription Categories](subscription-categories.md), then set its fee here |
| A member assigned a subscription category is flagged with a billing exception instead of being invoiced | No effective fee is configured for the category they are assigned, on the decision date | Set an effective fee for that category here — the member is never billed under their membership type's own rate as a fallback |
| The component Account/Item dropdowns are empty and show an amber notice | Xero is not connected, so the live account/item lists cannot be loaded | Type the account/item codes manually for now; reconnect Xero (see [Xero](xero.md)) to pick from the live lists |
| A season shows **Missing rates** | A membership type that carries its own nightly rates has none for that season — usually a type added after the season was created | Edit the season and fill in the rates the panel names. Nothing prices until you do; the booking is refused rather than charged a guessed amount |
| **No season covers &lt;dates&gt;** appears between two seasons | Those nights fall outside every active season, so nothing prices them and a booking including one is refused | Move one of the two windows to meet the other, or add a season covering the nights. Check the Active badge first: a deactivated season sitting in the gap covers nothing |
| A booking, or a change to one, is refused because "a guest has no nightly rate for one of the nights" | No active season covers one of the nights, or the season it falls in is missing that guest's nightly rate. Nothing was booked or changed | Check the Hut fees section for a **No season covers** note or a **Missing rates** badge, and set what it names. The booking or change can then be tried again |
| A season will not save: "Set at least one nightly rate" | Every rate box is empty, and a season has to price somebody | Enter at least one rate. An empty box is "no rate", so clearing them all would leave the season unable to price anyone |
| A per-family fee can't be invoiced | The club bills members individually, but a schedule still uses the per-family basis | Change that schedule to per-member or no-invoice (see [Subscriptions](subscriptions.md)) |
| A family has no billing member | No invoice recipient is set | Set the family's billing member (here or on the member's detail Family card) |

## Related links

- Back to the [documentation hub](../README.md).
- Feature hub: [Finance dashboard](../finance-dashboard/README.md).
- Sibling guides: [Subscriptions](subscriptions.md), [Seasons](seasons.md),
  [Membership Types](membership-types.md),
  [Subscription Categories](subscription-categories.md),
  [Family Groups](family-groups.md), [Age Groups](age-tier-settings.md).
- Reference: the
  [fee configuration lifecycle](../STATE_MACHINES.md#fee-configuration-lifecycle),
  the fee [operator workflow](../AUTHORITATIVE_FEES.md#operator-workflow),
  [annual fee components](../AUTHORITATIVE_FEES.md#annual-fee-components-multi-line-invoices-e6-1932),
  and [family billing mode](../AUTHORITATIVE_FEES.md#family-billing-mode) in
  `AUTHORITATIVE_FEES.md`, and the
  [Membership and joining fee authority](../../CONFIGURATION.md#membership-and-joining-fee-authority)
  reference.
