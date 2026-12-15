# Seasons

Audience: Operator

## What it is

The page that edits an existing **season window** — its name, type (Winter or
Summer), start and end dates, and whether it is active — for each lodge. Seasons
decide which nightly rates apply on a given night. Find it at
**Admin → Fees & booking rules → Seasons** (`/admin/rules/seasons`). Seasons are
lodge-scoped (ADR-005): you can also reach this page from **Admin → Fees & booking rules → Fees → Hut fees**
(or the lodge hub's "Seasons & Rates" card). That placement is
deliberate — you **add** a season and set its **nightly rates** in **Admin → Fees & booking rules → Fees → Hut fees**; this page only adjusts the dates and metadata of a season that already
exists, and never touches its rates.

Editing seasons needs **bookings edit** access; a view-only bookings role can
inspect the windows but not change them. Dates are NZ date-only lodge nights.

## When you'd use it

- Winter or summer starts or ends on a different date this year and you need to
  move a season's window.
- You want to activate or deactivate a season, or rename it.
- You are checking which season currently covers a set of dates.

## Step-by-step

### Review the season windows

1. Go to `/admin/rules/seasons` (from **Admin → Fees & booking rules → Fees → Hut fees**). The page lists each
   season as a card with its type badge (WINTER/SUMMER), an Active/Inactive
   badge, and its date range.

   ![Seasons page showing the Winter 2026 and Summer 2026-27 season cards in date order with type and Active badges, a gap warning between them, and the notice "To add a season or change its nightly rates, use Admin → Fees & booking rules → Fees → Hut fees"](../images/admin/admin-seasons.png)

   The cards are in **date order, earliest first** — the schedule as it actually
   runs. The screenshot above shows that order, and one of the gap warnings
   described below.

2. If the club runs more than one lodge, use the lodge selector to switch which
   lodge's seasons you see.

### Check for gaps in the schedule

A season prices every night from its start date to its end date, **including
both**. So one season runs straight on from the last if it starts the day after
the previous one ends — 1 October following a season that ends on 30 September
leaves nothing uncovered.

If any nights in between are left over, the page says so where they fall,
between the two seasons either side of them, and counts them above the list.
For example, a club whose winter ends on 30 September and whose next season does
not start until 1 December would see this between those two cards, with its own
two season names where the italics are:

> **No season covers 1 Oct 2026 to 30 Nov 2026 — 61 nights**
>
> *The season before it* ends the day before, and *the season after it* starts
> the day after. A booking for one of these nights is refused because nothing
> prices it — nothing is charged at zero and no neighbouring season's rates are
> used instead. Extend one of the two windows, or add a season to cover the
> nights.

Those nights cannot be booked: nothing prices them, so a member's booking that
includes one is refused. **The page only tells you — it never fills the hole
in.** Nothing is charged at zero, and neither neighbouring season's rates are
used instead. To close it, move one of the two windows here, or add a season in
**Admin → Fees & booking rules → Fees → Hut fees**.

Two things worth knowing:

- **A deactivated season does not count as cover.** If a window sits exactly in
  a gap and the page still reports the gap, check its Active badge — a season
  that is switched off prices nothing, and a booking for those nights is refused
  as if the window were not there at all. It is still listed, just above the
  warning, because it is usually the explanation.
- **Gaps that are entirely in the past are not reported**, and neither is the
  open-ended stretch after your last season — every club has one of those, and
  it is the end of the schedule rather than a mistake in it.
- **A newly set-up club sees one of these before it has configured anything,
  and that is correct.** First-run setup creates two sample seasons — a winter
  running June to September and a summer running November to March — with
  October deliberately left between them. So the very first visit to this page
  reports October as uncovered, which is true: nothing prices those nights.
  Replace the sample windows with your club's real ones (or extend one to meet
  the other) and the warning goes with them.

### Edit a season window

1. On a season card, click **Edit window**.
2. Change the **Season Name**, **Type** (Winter or Summer), **Start Date**,
   **End Date**, or the **Active** checkbox. Rates are not shown here and are
   left unchanged.
3. Click **Update Season**.

### Activate, deactivate, or delete

1. Use **Deactivate**/**Activate** on a card to toggle whether the season is
   live, or **Delete** to remove it. The confirmation names the season and
   warns that its nightly rates are deleted with it and that this cannot be
   undone: the season and its rates would need to be set up again.

### Add a season or change rates

1. To add a new season or change nightly rates, go to **Admin → Fees & booking rules → Fees → Hut fees** — the
   in-page notice links there. This Seasons page cannot create seasons or edit
   rates.
2. If the new season should charge what an existing one charges, use **New
   season from this** on that season in **Admin → Fees & booking rules → Fees → Hut fees** rather than retyping the
   grid. See [Fees](fees.md).
3. Activating, deactivating, editing or deleting a season here, like changing
   one in Fees, also refreshes your own lodge's non-member rates and season
   dates in the Other lodges list while its **Rates and season dates from the
   Fees page** switch is on (NZD clubs only). See [Lodges](lodges.md#edit-your-own-lodges-details).

## Settings reference

| Field | What it controls | Default | Notes / constraints |
| --- | --- | --- | --- |
| Season Name | The season's display name | — | Required; e.g. "Winter 2026" |
| Type | Winter or Summer | Winter | Drives which seasonal rates apply |
| Start Date / End Date | The season window | — | Required; NZ date-only |
| Active | Whether the season is live | on | Inactive seasons are dimmed in the list |
| Lodge selector | Which lodge's seasons are shown | first/only lodge | Only shown with more than one active lodge |

> Nightly rates are **not** on this page. Add seasons and set rates in **Admin → Fees & booking rules → Fees → Hut fees**; this page edits an existing season's window only.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| I can't find Seasons in the admin menu | It is a page of the **Fees & booking rules** hub, which the menu lists only to an admin with bookings access | Open **Admin → Fees & booking rules → Seasons**, or **Admin → Fees & booking rules → Fees → Hut fees** and its Seasons & Rates card; or go to `/admin/rules/seasons` |
| I can't change the nightly rate here | This page edits windows only, not rates | Change rates in **Admin → Fees & booking rules → Fees → Hut fees** |
| The Edit form is missing | Your admin role is view-only for bookings | Ask a full admin for bookings edit access |
| "No seasons configured yet" | This lodge has no seasons | Add one in **Admin → Fees & booking rules → Fees → Hut fees** |
| Rates look wrong for a date | The date falls in a different (or inactive) season than expected | Check each season's window and Active state |

## Related links

- Back to the [documentation hub](../README.md).
- Sibling guides: [Booking Policies](booking-policies.md),
  [Age Groups](age-tier-settings.md), [Promo Codes](promo-codes.md).
- Reference: the
  [fee configuration lifecycle](../STATE_MACHINES.md#fee-configuration-lifecycle),
  the fee operator workflow in
  [`AUTHORITATIVE_FEES.md`](../AUTHORITATIVE_FEES.md#operator-workflow), and the
  [core data model](../ARCHITECTURE.md#core-data-model).
