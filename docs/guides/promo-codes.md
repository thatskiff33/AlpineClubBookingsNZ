# Promo Codes

Audience: Operator

## What it is

The page for creating and managing discount codes and vouchers — percentage
off, a fixed amount off, free nights, or a fixed nightly price — with usage
caps, date windows, member restrictions, and optional Xero accounting codes.
Find it at **Admin → Fees & booking rules → Promo Codes**
(`/admin/rules/promo-codes`).

Managing promo codes needs **bookings edit** access. The create/edit form can
also pull your Xero chart of accounts and items; if your role has no finance
access, those fields fall back to plain text entry. Money is entered as a plain
number such as `25.00` and stored as integer cents; dates are NZ date-only lodge nights.

## When you'd use it

- You are running an early-bird or seasonal discount and need a code members can
  enter at booking.
- You want to give specific members a personal voucher (for example free nights
  as a prize or thank-you).
- You want to cap how many times a code can be used, or restrict it to certain
  dates, lodges, or members.
- You need to deactivate, archive, or restore a code.

## Step-by-step

### Review existing codes

1. Go to **Admin → Fees & booking rules → Promo Codes**. Each active code is a card
   showing the code, its type badge, its benefit, **Benefits given** (how many
   times the code has actually changed someone's price — counted once per member
   per booking, which is what the total-uses limit counts), **Members who
   benefited**, and validity, plus **Deactivate**, **Edit**, and
   **Delete**/**Archive** actions. Underneath the benefits figure the card always
   says how many bookings the code has been applied to, and how many of those
   applications gave nobody anything — a useful hint that a code is
   misconfigured for the stays people are actually booking.

   ![Promo Codes page: active code cards (FLAT50, STAY3GET1, MATE20, WINTER15) with type badges, benefit summaries, and an Add Promo Code button](../images/admin/admin-promo-codes.png)

   > The screenshot predates the label change and still shows the older
   > "Redemptions" / "Unique members" wording; it needs a manual refresh.

2. Open the **Archived Promo Codes** section at the bottom to see and restore
   archived codes.

### Create a code

1. Click **Add Promo Code**.
2. Enter a **Code** (auto-uppercased, for example `WINTER20`) and an optional
   **Description**.
3. Choose the **Discount Type** and fill the fields it reveals:
   - **Percentage Off** — a percentage per individual (1–100).
   - **Fixed Amount Off** — an amount off per individual (NZD).
   - **Free Nights** — free nights per individual, with an optional lifetime cap.
   - **Fixed Price per Night** — a fixed nightly price per eligible individual,
     used either as a set price or a cap.
4. Set any **Usage limits** (guests per booking, unique members, uses per
   member, total redemptions — leave blank for no limit) and any date windows.
   Only an application that actually delivered a benefit — money off, a price
   change in either direction, or a subsidised night — counts toward these
   limits. If a member applies the code and it works out to exactly nothing for
   their booking (a percentage or fixed amount off nights that are already free,
   or a fixed nightly price that happens to equal what they already pay), the
   application is still recorded in the redemptions report but uses up none of
   their allowance, and none of the code's.

   Note that a fixed nightly price used as a **cap** that never bites is a
   different case: the code simply does not apply to that booking at all, so
   nothing is recorded for it either way.
5. Set the flags — **Members only**, **Member guests only**, **Active** — and,
   if you use Xero, the optional item/account codes. Optionally restrict the
   code to specific lodges (multi-lodge) or assign it to specific members.
6. Click **Create Promo Code**.

### Deactivate, archive, or restore

1. Use **Deactivate** to stop a code being used without deleting it. A code
   that has been redeemed is **archived** rather than deleted (its history is
   kept); use **Restore** from the Archived section to bring it back.

### See who redeemed a code

1. Click **Redemptions** on any code (active, archived, or an internal
   work-party code) to open its redemption report. This view is available to
   view-only bookings admins as well — it changes nothing.
2. The tiles at the top come in two groups, and each tile says which it belongs
   to. **Applications**, **Members who applied it**, **Total discounted** and
   **Free nights used** count applications of the code and follow the filter you
   have set. **Benefits given** and **Members who benefited** are the two the
   usage limits are enforced against: they count only applications that changed
   someone's price, they are always all-time whatever the filter, and they are
   the tiles that carry a progress bar toward a cap.

   This report deliberately lists *every* application of the code, including any
   that delivered no benefit. Those rows are tagged **No benefit** in the member
   column, and the Applications tile tells you how many there are in total. Do
   not read a `$0.00` discount as "no benefit" on its own — a fixed nightly
   price set *above* a guest's normal rate raises their price, which is a real
   use with no discount; those rows show the price increase underneath the
   discount figure.
3. Filter by **redeemed date range** (quick presets or custom dates) and, on a
   multi-lodge site, by **lodge**. The tiles and table recompute for the filter;
   the tiles also show the all-time figure alongside the filtered one. **Reset**
   restores all dates, all lodges, and page 1 without closing the selected promo
   code's redemption report.
4. Each table row is one booking's redemption: when it was redeemed, the member
   (name and email, linking to their profile), the booking reference (linking to
   the booking), the lodge, the stay dates and nights, the eligible guest count,
   the discount, and the free nights used. A **Use #N** badge marks a member's
   second or later use of the code.
5. Bookings that split the promo across several members show an expander;
   open it to see each member's share of the discount and free nights.
6. Click **CSV** to download the full filtered list. The export is fetched in a
   single request and is recorded in the audit log as a privacy event (the
   applied filters and the row counts only — never the redemption rows
   themselves); ordinary paginated browsing of the report is not audited.
7. One export is capped at 10,000 rows. If the filter matches more than that,
   the download still happens but holds only the 10,000 most recent
   redemptions, an **Incomplete export** notice appears saying how many of how
   many rows you got, and the file is named `…-partial.csv`. Do not reconcile
   discounts from a partial file: narrow the redeemed-date range (or pick one
   lodge at a time) and export each window separately. The audit entry records
   the same shortfall, so a later reviewer can tell a partial export from a
   complete one. The notice describes the file you just downloaded under the
   filters that were set at the time, so changing a filter — or clicking
   **Reset** — clears it; after that the `-partial` in the file's name is what
   tells you the file is short.

### Which nights a code discounts

A code discounts the nights each guest actually stays. When a booking uses the
night-by-night grid, a guest can stay, say, the 10th and 12th but not the 11th;
the promo code box, on a new booking and on a booking's edit panel, then works
the discount out on those two nights, the same nights the price summary and the
save charge (#4199). A guest given their own Date In and Date Out with the grid
off is discounted over that whole continuous stay.

### What the promo code box shows on a booking's edit panel

On a booking's edit panel the box works the discount out on the same prices as
the price summary and the save (#4202). A night a guest already holds keeps the
price it was sold at, and only a night the edit adds is priced at today's
rates. So if the club's rates have changed since the booking was made, the
discount in the box is worked out on what the guests actually paid, and matches
the summary.

A night whose sold price the booking does not record is valued the same way in
both, from the guest's stored total (see
[Bookings — How a booking change is priced](bookings.md#how-a-booking-change-is-priced)).

The box also follows the changes an officer makes on the panel, as the summary
does: ticking or unticking a guest as another club's member, or linking a
placeholder guest to a member, re-prices that guest's whole stay in the box
too. On a school's booking, a code that benefits the person who made the booking
is refused in the box with the same message the summary gives, because a school
holds no member entitlement.

### What happens when a booking is edited and the code has run out

A promotion's usage limits are enforced again every time a booking is repriced —
a date change, guests added or removed, or an edit made from the booking's Edit
panel. Between the day the booking was made and the day it is edited, other
members may have used the code up.

When that happens the club's rule is deliberately generous, and it is worth
knowing so you can answer a member who asks:

- **The edit always goes through.** Nobody is ever blocked from changing their
  dates because somebody else used a promo code.
- **Everyone who was already getting the discount keeps it.** It is never taken
  back, and the member is never billed the difference for a change of dates.
- **Anyone the edit newly adds is priced at the normal rate** if the code has no
  room left for them. When there is not enough room for everybody, the people
  already getting the discount keep it, and the remaining room goes to the
  guests with the most expensive stays first — so the code is worth as much as
  it can be to the booking. (This is the same rule that decides who a
  "max guests per booking" limit covers, so the two never disagree.)
- **The member is told at the moment of the edit**, before they save, in one
  sentence naming who keeps the discount, who this edit has brought under it,
  and who is not covered, and stating that the total on screen already reflects
  it. The same sentence goes into their booking-modified email and onto the
  booking's own history, so nobody has to reconstruct it later. The redemptions
  report shows exactly who benefited.
  - The check is run once for the preview and again when the edit is saved, so
    if somebody else takes the last place in between, the panel shows the saved
    answer before it closes. The member reads what actually happened, not what
    was expected to happen.

Two consequences to expect:

- If you **lower a limit** on a code members are already using, the bookings
  that already have the discount keep it. **Benefits given** can therefore sit
  above the new limit for a while. That is correct, not a fault — the club
  honours what it already promised — and the figure comes back under the limit
  as those bookings pass. No new member is given the code while it is over.
  This holds for a free-nights limit too: a member who already has free nights
  on a booking keeps exactly those nights, even if the lifetime limit has since
  been lowered below them.
- If a code is completely used up and nobody on the booking was benefiting from
  it, the edit removes the code from the booking rather than pretending it still
  applies. Nobody loses anything, because nobody had anything.

### What happens to a code when a stay already under way is changed

A booking whose stay has started is never re-priced for its codes: every code it
carries is kept exactly as it was, even one that has since expired, been
switched off or used up, and nobody is asked about it again. If a change during
the stay leaves less to pay than the codes took off, their discount shrinks to
what is left, so the stay costs nothing and its price never rises for being
shortened (the club's normal change fee still applies). The redemptions report
then shows the smaller figure.

### Several codes on one booking

Once the **Several promo codes on one booking** module is switched on, a booking
can carry more than one code — for example two members sharing a group booking,
each using their own free nights. The booker chooses every code; nothing is
added for them. The rules (`INV-MONEY-038`, `INV-MONEY-039`):

- **A night is discounted once.** Each code covers only the nights no earlier
  code has already discounted. A member's own free-night code covers only that
  member's nights.
- **The booker's order decides.** Where two codes could cover the same night,
  the code earlier in the booker's list wins. The order is saved with the
  booking and can be changed by editing the booking. A code that would be left
  with no night to discount is refused with "Already covered by" the code that
  holds them.
- **A working-bee discount goes first.** It takes its working-bee nights before
  any code, and the codes cover the rest.
- **Each code keeps its own limits.** Uses, unique members and free-night
  budgets are counted per code, exactly as for a single code.
- **Removing a guest removes only their code.** When a re-price leaves a code
  nothing to discount — its holder left, or another code now covers its nights
  — that code alone is removed and the member is told which one and why. The
  other codes stay.

**A guest who has not yet accepted their place gets no discount.** A member
added from outside the booker's family waits as *pending* until they accept.
Until then no code — not even one typed at booking — discounts their nights.
When they accept, the booking's codes are applied again over their nights. On a
paid booking the **whole** reduction goes back — this is not a cancellation, so
no cancellation-policy percentage applies — and it goes back **the way the
booking was paid**: cash first — to the card, or for internet banking a bank
transfer the treasurer sends from the **Money to settle** card (beside the usual
refund credit note in Xero) — and whatever the cash cannot cover goes back as
the account credit it was paid with. Nobody is asked to choose. The owner gets the usual booking-changed email. A decline uses up
nothing. The price stays as it was until the booking is next edited when:
- a paid or invoiced booking's price would *rise*;
- the reduction cannot all go back the way it was paid (the cash still
  refundable and the credit applied do not add up to the price, for example
  after an earlier change kept part of a payment) — the codes then use nothing;
- the booking is waiting for officer review or on the waitlist, or the stay has
  started.

#### How the booker chooses the codes: guest chips

On the booking's review step, on its edit panel, and on Admin → Bookings → Book on Behalf, the booker sees each code they could use as a **chip** (#3492):

- **Their own codes**, as before.
- **Their guests' codes**, grouped under the guest who holds them and marked
  "applies to *name* only". A code two staying guests both hold is offered
  once, marked with both names; a code the booker holds too is offered as the
  booker's own. Only a guest member's codes that are assigned to them, active,
  and allowed at this lodge are offered — and only codes in the **own nights**
  assignment mode (the default). A code in the "booker picks guests" mode, or a
  group fixed-nightly code, can only be booked with by its own member, so it is
  never offered as somebody else's guest chip.

Nothing is applied until the booker presses a chip or types a code. With the
module on they can add several and change their order with **Move earlier**
and **Move later** beside each code; every amount on the review step is the
amount in that order. A working-bee discount combines with them on the review
step: it covers its own nights first and each code is priced after it. Editing
a booking saves the whole list, in its new order. With the module **off**, the
chips are still offered but a booking takes one code and a working bee stands
alone, exactly as before — and a booking that already carries several codes
(the module was on when they were added) shows them read-only on its edit
panel: they cannot be added, removed or swapped until the module is back on,
because a one-code change would release every other member's code. The edit
panel shows "Checking promo codes…" until it knows whether the module is on.

**Whose codes are shown is a privacy decision.** A guest's codes appear only
when the guest is in the booker's family, or is a member from outside the
family whom the booking treats as **confirmed** — they (or someone answering
for them) accepted their place, the club does not ask guests to accept and only
notifies them, an officer added them, or the booking was made before guest
consent existed. A guest who is still pending, or who declined, never shows a
chip. So on a new booking only family guests' codes appear; a friend's appear
on the booking's edit panel once they are confirmed, and the edit panel prices
them as the save will. The booker sees only each code and what it gives — not the
description you wrote for it, not how much of it is used. Every lookup is
written to the audit log as `promo_code.guest_lookup` (see the
[audit log guide](audit-log.md#guest-promo-code-lookups-3492)).

## Settings reference

| Setting | What it controls | Default | Notes / constraints |
| --- | --- | --- | --- |
| Code | The text members enter | — | Required; auto-uppercased |
| Discount Type | Percentage / Fixed Amount / Free Nights / Fixed Price per Night | Percentage | Reveals type-specific fields |
| Percentage / Amount / Free nights / Fixed nightly price | The discount value | — | Percent 1–100; money as a plain number such as `25.00`, stored as cents |
| Fixed nightly mode | Set everyone to this price, or use as a cap | Cap only | Fixed-price type only |
| Max nightly value covered | Cap the discount applied to any one night | unlimited | Percentage and Free Nights only |
| Usage limits | Guests/booking, unique members, uses/member, total redemptions | unlimited | Blank = no limit; only applications that gave a benefit count |
| Valid From / Until, Check-in From / Until | When the code and eligible stays apply | none | NZ date-only |
| Members only / Member guests only | Restrict who the code applies to | off | — |
| Active | Whether the code can be used now | on | — |
| Xero Item Code / Account Code | Post the discount line to a specific Xero item/account | none | Item's mapped account wins over the account code |
| Restrict to Lodges | Limit redemption to chosen lodges | all lodges | Multi-lodge only |
| Assign to Specific Members | Limit use to named members, with a scope choice | none | Own-nights-only or whole booking |
| Several promo codes on one booking (Admin → Club settings → Modules) | Whether one booking may carry more than one code | off | A rollout switch (#3826): while off, a second code on a booking is refused and a code entered on a booking with a working-bee discount replaces it, as before. Turn it on only after the upgrade that added it has fully cut over |

## After upgrading to this release

Usage limits used to count *any* application of a code, even one that gave the
member nothing. They now count only applications that actually changed someone's
price, and a one-off repair runs during the upgrade to remove the historical
benefit-free entries.

So the first time you open this page after upgrading, expect the **Benefits
given** figure on some cards — and the matching progress bar on the redemptions
report — to be **lower than it was**, sometimes noticeably. Nothing has been
deleted from the history: every application is still listed on the redemptions
report, tagged **No benefit** where that is what it was. A code that looked
exhausted may become usable again, and a member who was told "you have already
used this promo code" for an application that did nothing for them can use it.
That is the intended correction, not a fault.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| The page is read-only | Your admin role is view-only for bookings | Ask a full admin for bookings edit access |
| **Benefits given** dropped after the upgrade | Benefit-free applications no longer count toward the limits, and the historical ones were cleared | Nothing to do — see [After upgrading to this release](#after-upgrading-to-this-release) |
| A row shows a `$0.00` discount but counts as a use | A fixed nightly price set *above* the guest's normal rate raises their price, which is still a use | Check the price change shown under the discount figure on the redemptions report |
| Xero item/account fields are plain text boxes | Your role has no finance access, or Xero data failed to load | Enter the codes manually, or ask a finance admin — the code still works |
| Delete became Archive | The code has redemptions and its history must be kept | Use Archive; **Restore** it later from the Archived section |
| A code won't apply to a booking | It is inactive, expired, capped out, or restricted to other members/lodges/dates | Check the Active flag, date windows, usage caps, and any member/lodge restriction |
| A member says one guest on their booking got the discount and another did not | The code ran out of uses partway through their edit; everyone who already had it keeps it and new people are priced normally | Nothing to do — see [What happens when a booking is edited and the code has run out](#what-happens-when-a-booking-is-edited-and-the-code-has-run-out); the redemptions report shows who benefited |
| **Benefits given** sits above the limit after you lowered it | Members who already had the discount keep it; the club does not bill back a promise already made | Nothing to do — it comes back under the limit as those bookings pass, and no new member is given the code meanwhile |
| No promo codes appear | None have been created (the demo seed ships none) | Click **Add Promo Code** to create one |
| A second code is refused with "Already covered by …" | Every night it could discount already carries an earlier code in the booker's list | Move it earlier in the booking's list, or leave it off — see [Several codes on one booking](#several-codes-on-one-booking) |
| A code gave a guest's nights nothing | The guest is still pending acceptance; no code discounts their nights until they accept | Nothing to do — the codes are applied again when they accept |
| A guest accepted but the price did not drop | The booking's lower price could not all go back the way it was paid, or the booking was under review, waitlisted or already under way | Edit the booking: the ordinary edit re-prices its codes |
| "Only one promo code can be used on a booking" | The **Several promo codes on one booking** module is off | Turn it on (Admin → Club settings → Modules) once the upgrade that added it has fully cut over |
| A guest's code does not appear as a chip | The guest is from outside the booker's family and is not confirmed yet (on a new booking, no outside guest's codes appear at all); or the code is in the "booker picks guests" mode or is a group fixed-nightly code, which only its own member can book with; or it is inactive, expired, used up, or not allowed at this lodge | Ask the guest to accept their place; the chip then appears on the booking's edit panel. Otherwise check the code's assignment mode and settings |
| The booker cannot add a second chip | The **Several promo codes on one booking** module is off, so a booking takes one code | Turn it on (Admin → Club settings → Modules) once the upgrade that added it has fully cut over |
| A booking's edit panel lists its codes but offers no way to change them | The booking carries several codes and the **Several promo codes on one booking** module is off | Turn it on (Admin → Club settings → Modules); other changes to the booking still re-price its codes meanwhile |
| "Too many requests. Your guests' promo codes can't be checked just now" under the promo codes | The guest-code lookup is limited to 30 a quarter-hour per member; until it answers, no guest chip is offered and the edit panel shows a several-code booking's codes without changes | Wait a few minutes and reload; an ordinary booking uses a handful |
| "We couldn't check your guests' promo codes just now" | The guest-code lookup failed | Reload the page; if it keeps happening, check the server log |

## Related links

- Back to the [documentation hub](../README.md).
- Sibling guides: [Book on Behalf](book.md), [Booking Policies](booking-policies.md),
  [Seasons](seasons.md), [Payments](payments.md).
- Reference: promo application in the
  [booking/payment flow](../ARCHITECTURE.md#booking-and-payment-flow), the
  [payment lifecycle](../STATE_MACHINES.md#payment-lifecycle), and money rules in
  [`money.md`](../invariants/money.md).
