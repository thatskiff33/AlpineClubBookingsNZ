# Waitlist

Audience: Operator

## What it is

A paginated queue of waitlisted bookings — members waiting for a bed on nights
that were full — where an admin can **force-confirm** an entry, with dialogs
that handle overbooking and whether to email the member. Find it at **Admin → Bookings → Waitlist** (`/admin/booking-desk/waitlist`).

The waitlist is gated by the **`waitlist`** module, which also gates the
force-confirm action. Force-confirm itself sits in the **bookings** permission
area, so a view-only bookings role can browse the queue but not act on it. Money
is integer cents (shown in the club's currency); dates are NZ date-only lodge nights.

One waitlist repair does not live on this page. **Return to waitlist**, for a
free booking whose confirmation got half-way, sits on the booking's own page
under **Admin tools** — this queue lists only entries that are still waitlisted,
which by definition that booking is not. See
[Return a stranded free confirm to the waitlist](#return-a-stranded-free-confirm-to-the-waitlist).

## When you'd use it

- A night frees up and you want to confirm the next waitlisted member.
- A member accepts a waitlist offer and you need to push their booking through.
- A member's free waitlist confirmation got stuck and you need to give them
  their place back.
- You want to see who is waiting, in what order, and whether their offer email
  was sent.

## Step-by-step

### Open and read the queue

1. Go to **Admin → Bookings → Waitlist**. The header shows the total
   count. Each row shows the position, member, stay, guests, price, status, the
   source/offer context, when it was created, and a **Force Confirm** action.

   ![Waitlist queue: waitlisted and waitlist-offered entries with position, stay, price, status, offer context, and Force Confirm buttons](../images/admin/admin-waitlist.png)

2. The **Source** column explains each entry — for example "Position #2 waiting
   for capacity" or "Offer expires {date}" — and flags an offer email that is
   missing, undeliverable, or may already have arrived, with a link to review
   email deliverability.

3. **What the position means.** It is the entry's place in its own lodge's queue
   right now, worked out each time the page loads, so it moves up as soon as
   anyone ahead cancels, is offered a bed, is confirmed or drops off. It can
   also move down: an entry whose offer lapsed, a silenced entry whose **No
   emails** is turned off, or a booking returned to the waitlist takes its
   original place again, and where the queues are ordered by join time alone,
   an older opt-in from another lodge counts ahead even if that lodge is
   closed. Only entries with overlapping nights count, so
   two entries can both be #1 at different lodges or on stays that do not
   overlap. The number is not a promise of who is offered next: a bed goes to the
   first entry whose party fits, so a smaller party further back can be offered
   first. An entry with an offer out shows the offer instead of a number.

   A [deactivated lodge](lodges.md#deactivate-a-lodge) gets no new offers.
   Its entries stay visible without numbers. **Source** says whether the
   member may still get offers at other open lodges they chose, or offers are
   paused. They pause when the member chose no other open lodge, and when the
   entry has a promo code or a working-bee discount, because such an entry is
   never offered at another lodge. **No emails** pauses all offers. The original
   join time still counts when the lodge reopens. An offer made just before the
   lodge was deactivated, whose email the app had not started on, is not sent:
   the entry goes back to its original place
   ([with three exceptions](lodges.md#deactivate-a-lodge)).

   "May" is deliberate: when a bed frees at the other lodge, the member is
   offered it only if they are allowed to book there and that lodge has rates
   for their nights. The stay must also meet
   [that lodge's rules](#when-a-rule-blocks-an-offer). A paid-up adult must be
   paid up for that lodge's booking too. A member they invited does not count until
   they have agreed to the other lodge, so such a party waits for its own lodge.
   So does a party with a member who agreed to come, if you have since switched
   member guests off, because that member could not be asked again. If you switch
   them off after the offer, accepting it returns the party to the waitlist.

4. **When an offer lapses.** The entry goes back to its original place and
   number, and in the same run the place is offered to the next party behind it
   that fits. The member whose offer lapsed is considered last for that place,
   so a lone entry is offered it again. Anyone else whose offer lapsed in the
   same run is considered just before them, at whichever lodge, after everyone
   who has not just had a turn. That holds even where your club serves the
   lodge's own queue first:
   members from other lodges who opted into this one and have not had the
   offer come before the lodge's own member who just let it lapse. If offers
   keep lapsing, the place moves on down the queue and only comes back to the
   front once everyone has had a turn. This also holds when the member's offers
   are paused: the place still goes to the people behind them first.

   Things to know:

   - Serving the lodge's own queue first gives way only in the re-offers of
     that run. Every other offer still goes to the lodge's own waiting members
     before anyone from another lodge.
   - Nothing marks the entry, so when a different place frees on the same
     nights (a cancellation, say), it is considered in its usual place and can
     be offered that one.
   - In the re-offer itself, an entry ahead of the lapsed one that has not yet
     had this offer (its party did not fit an earlier opening, for example) is
     considered after those behind it; it keeps its place.
   - Each lapsed offer gets its own re-offer, so when several lapse on the same
     nights there can briefly be more offers out than free beds. There are
     never more out than before they lapsed, offers do not take a bed from the
     lodge's capacity until accepted, and anyone who accepts after the beds have
     gone is told so and stays on the waitlist.
   - If one re-offer fails, for whatever reason, the others still go out, the
     failure is logged, and the waitlist job reports that run as failed with
     its counts, even if the job had to retry part of the run. That place is
     not offered again until something else frees a place on those nights.
   - The waitlist job runs one copy at a time. If two copies ever ran at the
     same moment, each would know only the offers it expired, so two members
     whose offers lapsed together could be offered each other's places for one
     round.

### What sends an offer

You do not send offers from this page. When a bed comes free, the first entry in
the queue whose whole stay now fits is offered it. One change to a booking makes
at most one offer, even if it frees several beds. When one save moves several
linked bookings, each of them can make its own. These changes look for someone to offer:

- a booking is cancelled;
- a booking is edited so that it needs fewer beds on any night: a guest is
  removed, one guest's nights are cut, or the stay is shortened or moved;
- a member added as a guest declines, or does not answer in time, and is taken
  off the booking;
- an unpaid booking loses its place, or an earlier offer lapses;
- a waiting member's first night passes. See [The daily check](#the-daily-check).

Moving a stay from 1 to 4 September to 2 to 5 September frees only the night of
1 September. Someone waiting just for 3 September will not get that offer, even
if a bed is available. Simply extending the stay or correcting a name sends
nothing. Nor does moving an unpaid booking that was holding no bed. The booking
is saved first, so a problem with the offer never undoes it.

If you use **Shift dates only** on a booking with an open offer, the nights it
gives up are offered to the next person whose stay needs one of them and now
fits. An open offer does not hold a bed, so the two offers can overlap, and the
first to confirm gets the place. Any other edit to a booking with an open offer
sends nothing, so check the queue yourself afterwards.

Moving an entry that is still waiting does not send it an offer, even if a bed
is free on its new dates. Check the queue after you move one.

The search covers the whole club. An older entry at another lodge can get the
one offer at its own lodge if it has room. An offer **away** from the member's
chosen lodge requires their opt-in to the lodge where the bed came free.
When an offer at another lodge lapses or is cancelled, the place came free at
that lodge.
The waitlist job removes past stays on their checkout day, not on arrival. Until
then a waiting member can still be offered [the nights left](#when-a-night-has-passed).

### The daily check

Soon after midnight in the club's time zone, the waitlist job looks for members
who are still waiting, whose first night has passed and who have a night left.
Each open lodge they are waiting for gets one search a day for someone to offer.
Nothing needs to be cancelled first.

For example, Sam is waiting for 1 to 4 September and only 1 September is full.
Soon after midnight on 2 September, Sam is offered the 2 nights left. If
2 September is full too, the search on 3 September offers Sam the last night.

- **Each search makes one offer.** If two parties are waiting and both would fit,
  the second waits for the next day, or for a bed to come free.
- **A member's own lodge comes first.** If the search at one lodge reaches a
  member who is waiting at another, and their own lodge has room too, they are
  offered their own. That offer still counts as the one search for the lodge being
  searched, so the next party there waits for the next day.
- **A member whose offer has just lapsed goes last.** Anyone else who fits is
  offered first.
- **An open offer does not hold the bed.** The next day a second person can be
  offered the same bed while the first offer is still open. This can also happen
  on the same day if an offer lapses at the same time as the daily search, or if
  two lodges' searches both lead to an offer at the same lodge. The first to
  accept gets it.
- **If the job was not running for a day**, the next day makes one search, not
  one for each day missed.
- **If a search fails**, that lodge is searched again on the job's next run,
  about 30 minutes later. The job usually shows as failed. If the database fails
  while an offer is being priced, it can show as successful with no offer made.

### When a rule blocks an offer

A member is not offered a bed that the lodge's rules would refuse when they
accept. The search passes them over and tries the next person. Two rules count:

- the lodge's **minimum stay**; and
- the **paid-up adult** rule, where your club prices members with an unpaid
  subscription as non-members.

For example, Sam is waiting for 2 nights at Lodge A and would also take Lodge B,
which needs 3 nights. A bed comes free at Lodge B. Pat, next in line, wants
3 nights and gets the offer. Sam stays first in line for Lodge A.

- **Where you see it.** The **Stay** column says **No offer for now at:** and
  names each lodge and its rule. The member sees the same on their booking. It
  goes when the rule, the dates or the party no longer block the stay.
- **The member keeps their place.** They cannot change a waiting booking
  themselves, so the note tells them to ask you. You can change its dates or party
  from the booking.
- **The member is emailed once** for each lodge and each reason
  (**Waitlist Offer Blocked**): at the first search that reaches their entry and
  passes them over for it, or
  when they accept an offer and are put back on the waitlist for it. The email
  names the lodge, the dates and the rule, and says they keep their place. It never
  says whose subscription is unpaid. They are not emailed again about that lodge
  and reason, even if the rule is lifted and comes back. Nothing is sent while
  **No emails** is on, and nothing is sent just because someone opened a page.
  Officers get no email. After a busy search some of these arrive over the next
  few hours. One that is no longer true when its turn comes is not sent. If
  that reason applies again, or **No emails** held the email back and is now off, the
  next search that passes them over sends it.
- **It does not mean a bed was free.** The rules are checked before the beds, and a
  bed freed at one lodge starts a search that looks at other lodges too. So the
  email can come while that lodge is full. It is still true, and it gives the
  member time to ask for other dates.
- **If you add or tighten a minimum stay**, members already waiting are passed
  over from the next search. If one has an open offer, accepting it returns them
  to their place on the waitlist.
- **If you joined the member to the waitlist yourself**, they can be offered a
  stay shorter than the minimum, but only at the lodge you chose. Another lodge's
  minimum stay still applies, and so does the paid-up adult rule.
- **You can still confirm by hand.** **Force Confirm** checks neither rule.
- **Other rules can still refuse an accept**: a lodge that requires an adult
  member to stay, or a member already booked on the same nights.

### When a night has passed

A waiting member keeps their place when their first night passes, and is offered
only the nights left.

For example, Sam is waiting for 1 to 4 September, three nights at $50. On
2 September a bed comes free. Sam is offered the 2 nights left, for $100. It does
not matter whether 1 September was full.

- **A night passes at midnight**, in the club's time zone. At 11pm on
  2 September, the night of 2 September can still be booked.
- **The price is worked out again** for the nights left, at today's rates. A
  guest who was only staying a night that has passed is taken off the booking. A
  promo code that depends on the arrival date is still judged on the date the
  member first asked for. At another lodge, the price is that lodge's price for
  the nights left.
- **If the nights left cannot be priced**, for example because a rate is missing,
  no offer is made and the next person is tried.
- **The minimum stay** counts the nights they asked for, unless you choose
  otherwise for the club or a lodge. See
  [Booking Policies](booking-policies.md#waitlist-when-a-night-has-passed).
- **If another night passes before they accept**, nothing is booked straight
  away. They are shown the new dates and price and asked to confirm again. The
  offer still ends at the same time.
- **If the nights left have no adult staying**, the booking waits for your review
  when the member accepts, and they cannot pay until you approve it. You get the
  booking review email. If there is nothing to pay at the member's own lodge, the
  stay is booked at once, and the party cannot check in until you approve it. If
  that stay is also held for a non-member, it is booked only once the hold has
  ended and you have approved it. At another lodge, you must approve it before it
  is confirmed.
- **An invited member counts as an adult only once they have agreed to come.** An
  offer at another lodge makes a new booking, so a member who agreed to the first
  lodge is asked again for the new one. One who has not answered yet keeps the
  same deadline, and one who said no is not asked. For example, Anna agrees to
  join Sam and a child at one lodge, and Sam accepts a place at another. Anna gets
  an email about the new lodge, and the booking waits for your review. It still
  waits after Anna agrees. Before Sam accepts, the offer says that Anna will be
  asked again, that the booking may need an officer's approval, and that it may be
  refused if the lodge requires an adult member to stay. If your
  club only tells members they were added, Anna still counts and is told.
- **If a review was already waiting for your decision**, a booking at the member's
  own lodge waits for it in the same way, even when an adult has agreed to come
  since. If there is a price to pay, it keeps its beds.
- **If a stored night price is unknown after an edit**, the entry is not offered
  once a night has passed, and it cannot be confirmed by hand. Changing season
  rates cannot fix it. Check availability before cancelling and booking the
  remaining nights afresh. Cancelling loses the waitlist place.
- **At another lodge**, a very old entry that has no price for each night is
  passed over once a night has gone. You can still confirm it by hand.

#### When you approve a stay from the waitlist

Nights can pass while the booking waits for your review. Approving takes them off
and shows you the new dates and price, how many guests came off, whether the stay
is now booked, and any credit that went back. The approval email tells the member
which nights passed, and the dates and price now.

This is the same when the stay was already approved and came back to you, because
an adult joined it and later took themselves off. If the lodge was full by then, the
booking holds no beds while it waits.

- **The member pays the price they accepted**, less the nights that have passed.
  Each night left keeps its price, whatever the rates are now. A promo code they
  accepted still counts, even if it has since ended. The total is never more than
  they accepted. For example, Sam accepted three nights for $150. One night
  passes, then the rate goes up. You approve two nights for $100.
- **If you changed what a promo code takes off while the booking waited**, the
  member gets whichever is cheaper for the nights and guests left: what the codes
  took off when they accepted, or what they take off now. With more than one
  code, they are compared all together. An older booking may not record what its
  codes took off. Then only what they take off now counts, so if you cut a code
  the member can pay up to the whole total they accepted, even though a night has
  passed. Check the new price.
- **If you changed who a promo code is for**, it still counts for whoever it was
  for when they accepted. An older booking may not record that. Check its new
  price: it can be higher than you expect, but never above the total they
  accepted.
- **A promo code used only for a guest who has come off** is given back, so that
  member can use it again. One exception is an older booking that does not record
  what its codes took off: if you have cut a code since, or changed who it is for,
  the code can stay used. The other is a booking whose stored total is lower than
  its guests' prices add up to, where the codes would take off more than that
  total leaves to pay.
- **Credit** used on the booking above the new price goes back to the member.
- **If nothing is left to pay**, the stay is booked when you approve it. If the
  lodge has no bed, nothing changes: free a bed and approve again, or decline.
  If another booking holds the whole lodge, the message says so: clear that hold
  and approve again, or decline.
  If you choose to email the member, they get the approval and the confirmation.
- **If the price would fall and the booking already has an invoice, a bank transfer
  or a payment**, it cannot be approved. Decline it, then make a new booking for
  the nights left.
- **If every night has passed**, decline it. A stay that had already finished when
  you confirmed it by hand stays whole.

In the queue, **Stay** shows the nights left and the dates asked for. A price
marked **Includes nights that have passed** is worked out again when the entry is
offered.

These changes free beds but do **not** send an offer, so check the queue
yourself afterwards: releasing an admin capacity hold or a whole-lodge hold, a
quote that lapses or that the requester cancels, a request approved for fewer
people than were held, a policy-exception hold that ends, and a custodian's bed
given up.

### Filter the queue

1. Use **From**, **To**, and **Page size**, then click **Apply**. Click
   **Reset** to restore empty dates, 25 rows, and page 1. The filters are stored
   in the page URL; unrelated URL context is preserved.

### Force-confirm a booking

1. Click **Force Confirm** on the entry.
2. If confirming would email the member (the booking lands paid), the **Email
   the member about this confirmation?** dialog appears — choose **Confirm and
   email member** or **Confirm without emailing**. Your choice is recorded in
   the audit log.

   If the booking has **No emails** turned on
   ([Bookings](bookings.md#turn-off-all-emails-for-one-booking)), there is no
   choice to make — the confirmation is withheld either way — so the dialog
   says emails are off and offers only **Force-confirm booking**. The withheld
   confirmation is then listed on the booking itself for you to relay.
3. If the booking would exceed capacity, the overbook dialog lists the affected
   dates. Click **Confirm Anyway (Overbook)** to proceed — this writes a
   critical audit record you can open from the confirmation.

If some nights have passed, only the nights left are booked and charged, and you
are never refused for the minimum stay. If those nights cannot be priced, nothing
changes and the message says what to do. A stay that has completely
finished can still be confirmed: it is booked and charged whole.

### Return a stranded free confirm to the waitlist

Very rarely, confirming a **free** waitlist offer gets half-way: the offer is
used up and the booking moves to payment-pending, but the final step cannot
finish and cannot undo itself. The booking then owes nothing, blocks nobody
else's nights, and has no offer for the member to retry, so it will not clear on
its own. The member is told exactly that at the time, and Admin → Help & system → Audit Log
lists it under `waitlist.confirm_offer_release_failed`.

1. Open the booking from **Admin → Bookings → Bookings**. The waitlist queue will not show
   it — it is no longer waitlisted.
2. In the **Admin tools** card, press **Return to waitlist** and confirm.

The booking goes back on the waitlist for the same nights, its beds are freed
and offered to whoever is next, and the member is emailed that their waitlist
place is back at position N — unless the booking has **No emails** on
([Bookings](bookings.md#turn-off-all-emails-for-one-booking)), in which case the
message is withheld and listed on the booking for you to pass on. That email is
its own message, not the offer-expiry one: it says plainly that their offer did
not run out and that they need do nothing. The action is audited, and the entry
names the failure it resolves.

The button appears only where the audit log shows this failure on that booking
and it has not already been repaired — free, awaiting payment and no payment
record is not enough on its own, because several ordinary paths leave a booking
looking like that without it ever having been on a waitlist. If the booking has a
balance, or someone else has already confirmed or cancelled it, the action says
so and changes nothing. If it says something else is holding the booking right
now, nothing was changed either — wait a moment and press it again.

If the booking also has an admin hold on its nights, the confirmation dialog
says so: returning it to the waitlist releases that hold and the nights become
available to other members straight away. Set the hold again afterwards if you
still need it.

The alternative — cancel the booking and ask the member to rejoin — is still
available and is the right call when the nights are no longer wanted.
`docs/MAINTENANCE.md` has the full runbook, including how to find outstanding
cases in the audit log.

## Settings reference

The waitlist is a work queue, not a settings page. Its controls:

| Control | What it does | Default | Notes / constraints |
| --- | --- | --- | --- |
| From / To | Filter by stay date | empty | NZ date-only |
| Page size | Rows per page | 25 | 10 / 25 / 50 / 100 |
| Apply / Reset | Apply or restore the dataset defaults | — | Stored in the URL; Reset is disabled at defaults |
| Force Confirm | Confirm a waitlisted booking | — | Needs bookings edit access; may prompt for email choice and/or overbook confirmation |

Status chips include **Waitlisted** and **Waitlist Offered**; a warning line
appears when the booking still needs admin review. Offer-email badges show
whether the offer email was sent, queued, retrying, or undeliverable, or may
already have arrived (see [Troubleshooting](#troubleshooting)).

### Entries with "No emails" turned on

A booking with **No emails** switched on
([Bookings](bookings.md#turn-off-all-emails-for-one-booking)) behaves
differently on this board, and the badges say which case you are looking at:

- **"Silenced — will not be offered while emails are off"** — the entry is
  skipped when beds are handed out, so no offer is made at all. It shows no
  position, and it is not counted in anyone else's: the members behind it move
  up while it is silenced. Turning **No emails** off puts it back in its
  original place, and those behind it move back down.
- **"Offer email withheld (No emails)"** — an offer email was withheld, and that
  offer has since lapsed. Nothing needs doing.
- **"Offer email may already have arrived"** — the app stopped while it was
  sending the offer email, and **No emails** then withheld the second copy an
  officer asked for. The first copy may still have reached the member, so ask
  them.
- **"Offer live but emails are off — member not told"** — the entry has an offer
  that is still running, and the member will get no expiry warning and no
  confirmation if they accept. An offer does not count against the lodge's
  capacity until it is accepted, but it can already have a bed assigned on the
  bed board. This one needs an officer. If the offer email was withheld, it is
  never sent later, even when emails are turned back on; if no offer email has
  gone yet, turning emails back on lets one that is still owed go. Either way
  the member **can** still accept the offer from their booking page. Leave any
  bed it has been assigned in place, and contact them directly, or retract the
  offer.

Force-confirming any of these skips the email choice, as described above.

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Waitlist is missing from the admin menu | The `waitlist` module is off | Enable it under **Admin → Club settings → Modules** — see [`CONFIGURATION.md`](../../CONFIGURATION.md#module-controls-and-admin-modules) |
| **Force Confirm** is disabled | Your admin role is view-only for bookings | Ask a full admin for bookings edit access |
| "Offer email log missing" / "undeliverable" badge | The waitlist offer email did not send | Click **Review email recovery** to open the email deliverability page (`/admin/system/email-deliverability`) and re-send |
| "Offer email may already have arrived" badge | The app stopped while it was sending the offer email, so nobody can say whether it was delivered. It is not sent again by itself | Ask the member whether they have it before the offer runs out. If they do, choose **Archive** on [Email Deliverability](email-deliverability.md); the badge stays until the offer is accepted or ends. If they do not, choose **Try again** there. Trying again without asking could send it to them twice |
| The same badge, saying a second copy was not sent | Somebody chose **Try again**, but **No emails** was on for the booking, or the member's address was blocked, so only the first copy can have arrived | Ask the member whether they have the offer. If they do not, contact them directly: this email is not sent again |
| "Offer email held back (not the live site)" badge | This copy is not the club's live site, so it records emails and never sends them | Nothing to do: on the live site the email goes |
| "Some nights of this stay have passed, and the nights left could not be priced" | A season rate is missing for one of those nights | Check the lodge's season rates, then confirm again. Nothing was changed |
| "A night left has no stored price after an edit" | An earlier change to the booking left a night without a known price, and a season rate cannot fill it in | Check availability, then cancel the entry and make a new booking for the nights left. The waitlist place is lost |
| Confirming warns about overbooking | The lodge is full for those nights | Use **Confirm Anyway (Overbook)** only when you intend to overbook; it is audited |
| "Unpaid finished stay created" after confirming | The confirmed stay is in the past and unpaid | Chase it from the **Unpaid Finished Stays** queue on the [Bookings](bookings.md) list |
| A member says their free waitlist confirmation "did nothing", and the booking is not on this queue | The confirmation got half-way and could not undo itself | Open the booking from **Admin → Bookings → Bookings** and press **Return to waitlist** in the Admin tools card — see [above](#return-a-stranded-free-confirm-to-the-waitlist) |
- **No offer is being issued for some dates, and the log shows
  `INV-MONEY-029`** — the offer-time reprice recorded a promotion build-up that
  did not reconcile to the promotion's stored totals. That check runs after the
  reprice's usual "offer at the stored snapshot" fallback and deliberately fails
  the whole hand-out for those dates rather than issuing an offer with a
  build-up that lies. It can only happen through a code defect; report it with
  the booking id from the log entry.


## Related links

- Back to the [documentation hub](../README.md).
- Sibling guides: [Bookings](bookings.md), [Bed Allocation](bed-allocation.md),
  [Booking Requests](booking-requests.md).
- Reference: the
  [waitlist lifecycle](../STATE_MACHINES.md#waitlist-lifecycle), the waitlist
  cron in [`CONFIGURATION.md`](../../CONFIGURATION.md#cron-waitlist-and-backups),
  and [capacity and overbooking](../CAPACITY_MODEL.md#exceeding-the-ceiling-admin-overbook-overrides).
