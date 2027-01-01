# Bookings

Audience: Operator

## What it is

The master list of every booking the club holds — past, present, draft, and
cancelled — with a filter bar, an availability calendar, and a sortable table.
This is where an operator looks up a member's stay, checks who is booked on a
given night, spots bookings that still need review, and opens any booking to
manage it. Find it at **Admin → Bookings → Bookings**
(`/admin/booking-desk/bookings`).

Money is shown in the club's currency but stored as integer cents; every date is an NZ
date-only lodge night (no times), matching the rules in
[`money.md`](../invariants/money.md) and
[`booking-dates-and-capacity.md`](../invariants/booking-dates-and-capacity.md).

Officers with Bookings edit access can also send a new booking confirmation,
pre-arrival reminder or separate guest payment link from the booking's
**Send a fresh copy of a booking email** panel. See
[Email Deliverability](email-deliverability.md#send-a-fresh-copy-of-a-booking-email)
for recipients, link replacement and failure history.

## When you'd use it

- A member calls to ask about their booking and you need to find it by name or
  email.
- You want to see how full a night or week is before confirming a new booking.
- A booking is flagged **Review** (for example minors booked without an adult)
  and you need to jump to the approvals queue.
- You are chasing unpaid stays, cancelled bookings, or bookings whose Xero
  invoice is missing.
- You want to start a new booking on a member's behalf (the **+ Create
  Booking** button).

## Step-by-step

### Open the bookings list

1. Go to **Admin → Bookings → Bookings**. The page loads titled **All
   Bookings** with the filter bar, the availability calendar, and the results
   table below it.

   ![All Bookings page: filter bar, monthly availability calendar with status legend, and the bookings table below](../images/admin/admin-bookings.png)

2. The calendar shows the month with each night's remaining beds (for example
   "14 beds") and coloured bars for the bookings on those nights. The colour
   legend under the calendar maps each colour to a booking status. A row of
   status pills above it switches each status on or off, including **Awaiting
   Review**, whose bookings hold beds. Only **Cancelled** starts switched off.
   The browser remembers which statuses you switched off, and a status added
   later shows by default.

### Find a specific booking

1. Type a name or email into **Search member**. The list filters as you type
   (there is a short debounce, so pause briefly).
2. Narrow further with **Status**, **Month**, or **Payment** if needed.
3. Click the member's name in a row to open their member record, or the status
   chip to open the booking detail page.

### Filter the list

1. Use the always-visible filters for the common cases:
   - **Status** — All, or a single booking status (Pending, Confirmed
     (Unpaid), Paid, Waitlisted, Cancelled, and so on).
   - **Month** — All months, or a specific month such as "Jul 2026".
   - **Payment** — All payments, Stripe, Internet Banking, or No payment.
2. Click **More filters** for the advanced set (Deleted, Xero invoice state,
   Beds allocation state, Changes, Additional Payment, and three date ranges —
   Updated, Check In, Check Out). Active filters appear as removable chips, and
   the whole filter state is stored in the page URL so a filtered view can be
   bookmarked or shared.
3. Click **Reset** to restore search, every filter, sort, and page. In a
   multi-lodge club it keeps the selected **Lodge**, so Reset does not move you
   out of the lodge you are working in.
4. When the **Add another member as a guest** module is in use (or anything is
   still stuck from when it was), two **consent queue chips** sit above the
   table (#2307):
   - **Waiting for consent · N** — narrows the table to bookings holding a
     member-guest consent request nobody has answered yet. The number is the
     number of bookings the chip reveals.
   - **Consent needs attention · N** — swaps the table for a per-guest
     exception list: requests that were declined or lapsed but whose guest
     could **not** be removed automatically. Each row states *why it is stuck*
     (last guest on the booking, quote-priced, the booking's status, a stay
     that already started, a review still to decide, or a full lodge) and *what fixes it* — always the real remedy
     (cancel the booking, add another guest first, re-quote the request),
     never a dead-end. The number is the number of stuck guest rows. A decline
     on a paid booking whose reduction needs a refund-or-credit choice is stuck
     too, and since every change is now priced that includes bookings whose
     money used to be held for review: remove the guest from the booking
     yourself and make the choice there.

   Clicking an active chip clears it. Everything else on a booking's consent —
   who consented, who was told — shows as badges on the guest list of the
   booking's own page.

### Adding a guest who shares a name with the member's dependant (#3451)

When you add a typed (non-member) guest on **Edit Booking**, or retype an
existing one's name, and the name exactly matches one of the **booking owner's**
recorded dependants, the Guests card asks you which person it is — the same
question the booking screen asks when you book on a member's behalf. **This is
{name}'s dependant — book them as a member** moves the row onto the member side
when that dependant is in the member's family group; otherwise it says to put
them in the group under **Membership** first and come back to the booking.
**This is a different person with the same name** keeps them as a non-member
guest. Only the owner's own dependants are compared, never yours, and guests
whose names you have not changed are not asked about again. On your own booking
you are asked in the member's words, because it is your own family. If the
change then needs **Request Booking Officer approval**, the answer about an added
guest travels with the request, and approving it checks the answer again against
the member's records as they stand then.

A guest added through the API rather than **Edit Booking**
(`POST /api/bookings/[id]/guests`) is refused instead, with a message naming the
dependant and pointing at **Edit Booking**, because that route has nowhere to
take an answer.

### Add a member guest to somebody's booking (#2309)

There is no separate admin booking page in this app — you read a member's own
booking page with admin tools on it — so this lives in the same place a member
would find it. Open the booking, choose **Edit Booking**, and the Guests
card header carries two buttons — **+ Add Member Guest** and **+ Add Non-Member
Guest** — exactly as the booking wizard does. Pressing the first opens the finder
inside the card.

Three things about it differ from what a member sees, and all three are
deliberate:

- **The member is added straight away.** They are not asked first and no bed is
  held pending an answer, whatever the club's ask-first setting says. An officer
  adding somebody on a member's behalf is treated as the club having decided.
- **The member is always emailed to say so, and you cannot turn that off.** It
  is not the courtesy "…and email member" tick you get elsewhere on a booking —
  being put on somebody else's booking is something the person is entitled to
  hear about. The one thing that does withhold it is the booking's own **No
  emails** switch, and a withheld send is then listed on that booking's
  withheld-emails banner so you can see what was held back.
- **You can search by name even when members cannot.** The club's *let members
  search by name* setting is about members; it does not bind you. If your role
  carries membership access you get the name type-ahead including under-18s; if
  it does not — a Booking Officer role with membership access removed — you get
  the exact-email box instead, which is the same thing you have always had.
  Either way the lookup is recorded in the audit log against your name.

**Withdrawing a request or taking a member guest off** is the ordinary guest
removal, on the same edit panel — and on a row whose request nobody has answered
yet the control reads **Cancel request** rather than Remove, because the two are
different events to the member and send different emails. The member gets one email saying they are no
longer on the booking (or that the request has been withdrawn, if they had not
answered yet).

**Do not confuse this with "Confirm pending guests".** That button is about
charging a card and confirming a booking awaiting review, and has nothing to do
with member-guest consent. The consent surfaces say *awaiting approval* or
*consent* and never *pending guests*.

### Charge a visiting club's members at your member rate

Somebody you currently charge the **non-member** rate, who belongs to another
club's lodge, can be charged your **member** rate instead — the reciprocal
arrangement clubs have with each other. The public booking-request form already
asks "are you a member of another lodge?", but plenty of these people arrive
some other way: an officer
books them on behalf, or the answer only comes up later. This is how you set it
on any booking, at any time before the stay starts.

Open the booking, choose **Edit Booking**, and on the Guests card:

1. Tick **Member of Other Lodge**. An **Other Lodge Name** picker appears,
   listing the other lodges recorded on
   [Lodge → Lodges](lodges.md#other-lodges), and a column of
   tick boxes appears to the left of the guest names. Both are hidden again the
   moment you untick it.
2. Choose the lodge. The tick boxes come alive.
3. Tick each person who is a member of that lodge. Their fee is recalculated at
   your club's member rate **for their own age group** — an adult at the adult
   member rate, a child at the child member rate — and the new figure appears
   beside their name with the old one struck through. Unticking puts them back
   on the non-member rate.
4. Save. Any difference is settled the same way every other booking change is:
   more to pay, or a refund/credit, shown before you commit.

Things worth knowing:

- **A tick box appears beside anybody you currently charge the non-member
  rate.** That is usually a non-member, but not always: somebody who was added
  to the booking with **+ Add Member Guest** can still be on the non-member rate
  — a non-member contact created by an earlier booking, or a membership category
  your club prices at non-member rates — and they get a tick box too, because
  the rate is what the reciprocal arrangement is about.

  **Two groups get no tick box, for two different reasons.**

  Somebody **already on your member rate** has nothing to change: there is no
  non-member rate there to replace, so the box would do nothing.

  Somebody whose **subscription is unpaid** is left out deliberately, and this
  one is not about there being nothing to replace — they may well be on the
  non-member rate right now. It is that handing them your member rate is the one
  thing an unpaid subscription is supposed to cost them. The screen says so
  under the lodge picker. This holds whichever setting your club uses for unpaid
  subscriptions, including the setting that does not reprice anybody: what
  matters is that the subscription is owed.

  **That includes somebody who has let your subscription lapse while being a
  fully paid-up member of the partner lodge**, which reads harsh and is
  deliberate. If reciprocity won there, anybody could let their subscription
  lapse, name a partner lodge, and go on paying your member rate for good — and
  the whole point of the lapsed-subscription setting is to chase the money they
  owe you. Offering the tick with a warning beside it was considered and turned
  down in favour of the simple rule. If you want the reciprocal rate to apply to
  that person, settle their subscription first; the tick box appears as soon as
  it is paid.
- **The booking's own page says so afterwards.** Once saved, that person's line
  in the Guests list carries *(Other Club Member)* after their rate category —
  the note is what explains the member-rate fee beside it.
- **It changes the price and nothing else.** Their standing with your club is
  untouched: whatever they counted as before the tick — for the adult-member
  hosting rule, the guest hold, and member-only promotions — they still count as
  afterwards. The tick records that they are a member of *another* club, and
  says nothing about yours.
- **Clearing the lodge clears everybody.** Untick **Member of Other Lodge**, or
  set the picker back to *Select a lodge*, and every tick clears with it — you
  cannot record somebody as an other-lodge member of no lodge.
- **It works on a booking whose price you negotiated.** A booking that came in
  through the public request form usually carries a price an officer agreed
  rather than the standard rates, and most edits to those are refused so nobody
  disturbs what was agreed. This tick is allowed anyway — it is not a
  renegotiation, it just applies the rate you already offer members of that
  lodge, and everybody else on the booking keeps the price they were quoted. Set
  the tick on its own, though: combine it with a date change, adding or removing
  somebody, or a promo code and the edit is refused as usual.
- **Not with a member link for the same person.** Linking a placeholder guest
  to a member already re-rates them, so changing that guest's tick in the same
  change is refused: save the link first, then change the tick.
- **Only one lodge per booking.** A party split across two visiting clubs needs
  the officer to pick the one that applies, or to price the second club's people
  by hand.
- **Not once the stay has started.** The tick is refused mid-stay, because an
  in-progress booking prices its remaining nights through a different path and
  the change would silently settle nothing. Contact the office for a stay
  already under way.
- **It is an officer decision, and it is audited.** Members never see the
  control on their own booking.

### Change dates when guests stay different nights

On **Edit Booking**, **Multiple date ranges** opens automatically if a guest
has a gap. Changing the dates drops nights outside the new stay. Extending
either end adds nights for everyone who was staying the booking's first or
last night at that end. If shortening leaves the new end empty, those guests cover
it. Anyone left with no nights gets the whole new stay.

For example, Alex stays Friday through Sunday. Kim stays Friday and Sunday.
Add Monday and both pay for Monday. Kim still has Saturday off. Someone who
left on Saturday morning does not get Monday. Untick Monday for anyone who
isn't staying. Check each row and **New price** before saving. If nobody
stays at one end, the new nights there go to no one, and the editor shows the
date the selected nights will book. Tick the nights you want to add.

### How a booking change is priced

Every change to a booking — new dates, a guest added or taken off, a stay
shortened or extended, before or during the stay — is priced the moment it is
saved. Nothing is sent to an officer to work out, and the quote on **Edit
Booking** is exactly what saving charges or credits.

- **Nights a guest keeps** keep the price they were sold for.
- **Nights given back** are credited at what they were sold for. Where the club's
  records do not say what each night sold for on its own — an older booking, one
  created from a public request, or nights whose recorded prices do not add up to
  the guest's total — the guest's total is shared across their nights. Nights
  with a recorded price keep it where those prices fit inside the total, and the
  rest is split evenly over the others; where they do not fit, the whole total is
  split evenly. Either way the credits never add up to more or less than the
  guest was charged.
- **Taking a guest off** credits everything stored for that guest.
- **Nights added** are charged at today's prices.
- **The club's normal change fee** applies, as on any other change.
- **During the stay, a promo code is kept as it was**, even one that has since
  expired or been switched off. If the change leaves less to pay than the code
  took off, the code's discount shrinks to what is left: the stay is never
  charged for being shortened, and never priced below $0.

A booking whose total an older held change left out of step with its guests
keeps that difference through a new change: the change moves the total only by
what it changes itself, and the difference stays for the open review to settle.
If carrying it would take the booking's total below zero, the change is refused
with a message to contact the club, and nothing is changed.

A guest whose stored total is below zero, which the system cannot store, would
refuse the change with a message to contact the club; nothing is changed.

A booking changed before this way of pricing came in was held for an officer
review instead. Those reviews have all been settled or closed and the review
screens were retired; see
[Payments & Refunds](payments.md#decide-a-booking-change-the-system-would-not-price).

### Save a change without emailing the member

When you save a change to a member's booking you choose **Save and email member**
or **Save without emailing**. Saving without emailing means the member is not
told about the change.

There is one exception. If the change adds to what the member owes by Internet
Banking, they are usually still sent a payment request: the amount now due after
their account credit, and how to pay it, and nothing else about the change. The
dialog says so before you choose, and the [Audit Log](audit-log.md) shows both
that you chose not to email the member and whether the request was sent, delayed
or not sent.

- The request goes as soon as you save. If you save a second change that adds to
  the price, the member is asked again, for what it adds or for the new amount
  due, so they can get two messages.
- A change that lowers what the member owes sends no payment request of its
  own, even if some is still owing. If they have already been asked for more
  than they now owe, tell them the new amount yourself, or they may pay too much.
- If the member already has an invoice for the booking, a message with the new
  invoice's number goes instead. If the invoice was being raised as you saved,
  both can go; the second says a member who has already paid need not pay again.
- If the booking has no invoice yet, and already has bank money recorded on it
  or is marked as paid outside the app, nothing is sent. Follow those up
  yourself.
- If the booking was not yet paid and has no invoice, and the Xero module is
  off, nothing is sent. Ask the member yourself.
- For a place a group organiser pays for, the organiser is invoiced and the
  member is not asked.
- The same request goes when a guest's approval request is declined or runs out
  and that leaves the booking owing by Internet Banking.

This is where a request that does not reach the member shows. Ask the
member yourself if they still owe the money.

| What happened | Where it shows |
| --- | --- |
| The mail server refused it. It is tried again, usually 15 to 45 minutes later, and once more half an hour after that | **Admin → Help & system → Audit Log**, as "could not be sent yet". That entry is **not updated** when a later try succeeds, and no page lists the emails that were sent, so do not ask the member again straight away. Wait two hours after the save (26 hours if Xero is disconnected or not answering), then open **Email Deliverability**. If it lists neither the request nor the member's address, the request was most likely sent |
| It was to be tried again, but by then the booking had been paid or cancelled, its invoice was reduced or voided in Xero, or another change had altered what is owing | **Admin → Help & system → Email Deliverability**, with the reason and what to check |
| Every try failed | **Email Deliverability** |
| The app stopped while it was being sent, so it may or may not have arrived | **Email Deliverability**, as "Email delivery not confirmed" |
| The app stopped just after the change was saved, before the request was recorded | Nowhere, and the change itself may be missing from the **Audit Log** too. If the app stopped around the time a change was saved, and there is no payment request for that change, check whether the member still owes the money |
| The member has no email address, or the request could not be recorded | **Audit Log** only, as "was not sent to the member" |
| The member's address is blocked after a bounce or a complaint | The address is listed under **Active suppressions** on **Email Deliverability**. The **Audit Log** says it was not sent, unless the block came between the first try and the next |
| The booking's **No emails** switch is on | The withheld emails listed on the booking. With the switch on you are not asked whether to email the member, so what is listed for your own change is **Booking Modified**, which names the amount; a payment request is listed only for a guest's approval that was declined or ran out |

### Read the results table

1. The toolbar shows the count, "M bookings found"; when there is more than one
   page, the pager below the table gives the range ("Showing 26–50 of 101").
   Sort any sortable column (Member, Last Updated, Stay, Guests, Total,
   Status) by clicking its header.
2. Each row shows the member, the stay dates and nights, the guest count
   (total and how many are non-members), the price, the status chip, and the
   payment method. A **Review** chip on the Status cell links straight to the
   Approvals queue for that booking. A red **Money review** chip means the
   stored booking total does not reconcile to every recorded part. Open the
   booking to see every reason. The warning is diagnostic: it does not change
   the displayed price, charge, refund, credit, or invoice.
3. The Payment cell also says how much of the money has actually arrived. A
   fully settled booking reads **Paid**. One where a later change pushed the
   price up and the extra was never collected reads **Partly paid**, with an
   amber **"$210.00 due"** chip naming the shortfall. The booking's own status
   chip still reads **Paid** in that case, and that is correct — the stay is
   confirmed; it is the money that is short.

### Start a booking on a member's behalf

1. Click **+ Create Booking** (top right) to open the
   [Book on Behalf](book.md) wizard. If your admin role is view-only for
   bookings, this button is disabled.

### Chase money still owed after a booking change

The booking's confirmation now also shows its additional-payment information
(#4047). Card asks point the member to their own pay card; officers see a
read-only explanation. Issued supplementary bank invoices show each remaining
amount, invoice number and when it was checked, including on a finished stay.
**Check more invoices** reads the next group when there are many. These are
individual dated observations, never a current combined balance. An unavailable
or unissued amount says it cannot yet be confirmed. Check the invoice in Xero
or contact the member before chasing it. The admin panel and automatic card
reminders below keep their existing scope; bank supplements do not join those
reminders. Linked guests see a neutral stay confirmation.

For a place the group organiser paid for by internet banking, an increase bills
the organiser on a separate Xero invoice, including any late-change fee. The
organiser receives an app email naming the place, change, amount and invoice.
Reconcile their transfer in Xero. A missing combined invoice blocks the edit;
restore its record first. A Xero outage leaves the invoice queued for retry.

A later reduction takes unpaid extras off first, including unpaid fees, without
a policy percentage. Cancellation clears all unpaid extras. A part-paid
invoice's unpaid remainder is credited; its cash pays the change fee first.
The cancellation preview excludes only fees actually paid, matching the refund.
Paid price refunds follow the cancellation policy and go back to the organiser
by bank transfer. Complete the matching refund task after making that transfer;
the app then records the notes against the combined and extra invoices. Old
review-charge tasks remain refused. Historical missed bills use the reviewed
dry-run procedure in [Maintenance](../MAINTENANCE.md#reconcile-booking-and-xero-records).

When a change increases a booking's price after the booking has been confirmed —
adding a non-member guest to a paid booking, say — the difference becomes an
**additional payment** the member has to make from their own booking page. That
includes a booking the member paid for entirely with account credit: the extra
is asked for by card, whether or not the club uses Xero. It is
easy for that to be quietly forgotten by everybody.

If a later change brings the price back down before the member has paid that
additional payment, the reduction comes off the unpaid additional payment
first: the card request is cancelled, or replaced by a smaller one, and only
what is left of the reduction is refunded or credited under the club's policy
(#3954). The member's email says when the additional payment was cancelled
outright, and a smaller request gets its own Xero invoice. Where the booking's
Xero invoice had already billed the cancelled money, Xero also gets an
invoice-correction credit note for it. Where the booking's records cannot show
which invoice billed it, nothing is credited or invoiced, and the
booking-vs-Xero repair report lists the booking for a treasurer to check. If the member pays the old
request at the same moment, that payment is refunded in full automatically, or
the change is refused with "try again in a moment" and nothing is changed.

Two things are never reduced this way. An officer's review charge stays as the
officer set it. And a refund that an officer's financial review has already
decided is paid as decided.

Only confirmed, paid and completed bookings are counted and chased. A cancelled
booking keeps the record of what it once owed, but the club never asks for it and
no screen calls it outstanding.

1. Find the bookings that owe something: the **Bookings With Unpaid Additions**
   card on the admin dashboard, or the **Unpaid Stay Additions** view, which the admin search offers
   under Bookings. Both count stays that are still ahead as well
   as ones that have finished ("3 upcoming, 1 finished") and open the bookings
   list filtered to **Additional Payment: Still owing**.
2. Open a booking from that list. The **Additional payment outstanding** panel
   states the amount, when the change was made and how long ago that was,
   whether the last attempt to charge the member's card failed, and when the
   member was last emailed about it. It is read-only — you cannot take, waive,
   or zero the money from here; collecting it stays with the member's own card
   or with an ordinary booking change.
3. The member is chased automatically while the stay is still ahead: once a few
   days after the change, and once more shortly before check-in. The pre-arrival
   message names the amount too. Nothing is ever cancelled or expired because of
   an unpaid addition, and the automatic chasing stops once the stay is over —
   from then on it is a conversation, which is what the dashboard card is for.

   Automatic chasing covers changes made from the day this feature went live
   onwards. Anything that was already outstanding before then is shown on all
   the screens above but is never emailed about automatically — the club would
   otherwise have mailed its entire backlog in one go, quoting dates it could not
   reconstruct. Chase those by hand with the button below.
4. To chase now, click **Resend payment request email**. It sends the same
   message the automatic reminders send, and it **takes the place of** the
   automatic reminder that was coming: the member gets one message, not two.
   If they were already emailed within the last hour — by you, by another
   officer, or by the automatic reminder — you are told so and nothing is sent,
   so nobody is chased twice over. If the message cannot actually go out (a
   bounced address, or a member with no real email on file) you are told that
   too, rather than being shown a success you cannot rely on. Every re-send is
   recorded in the audit log.
5. If the booking has the **No emails** switch on (below), the re-send is
   refused outright with an explanation rather than silently withheld. Turn the
   switch off first if the member should hear from the club.

### Dietary/allergy information for a stay

When the club collects **Dietary/allergy information** (see
[Member Fields](member-fields.md#dietaryallergy-information-is-privacy-sensitive)),
each booking keeps its own copy for that stay, and a **Dietary/allergy
information** card on the booking page lists every guest on the booking —
members and non-members alike.

- **Where the value comes from.** When a member is first added to a booking, the
  booking copies their profile value at that moment. A non-member guest starts
  empty. A copy is made only while the field is switched on. A member who has
  been asked to agree to being on somebody else's booking gets nothing copied
  until they agree; when they do, their current profile value is copied if the
  booking's entry is still empty. If you add a member as a guest yourself, you
  will see their current profile value on the booking — that is expected, and
  your view of the booking is audited like any other.
- **It belongs to this stay.** A member changing their profile later does not
  change the booking, and changing the booking does not change their profile.
  Use it for a one-off trip requirement, or to record a non-member's needs.
- **It is cleared after the stay.** By default every guest's value is removed
  30 days after their stay ends, whatever the booking's status. The club sets
  the period, or switches it off, under **Admin → Club settings → Privacy & Retention**. A value
  you type on a stay that ended longer ago than that is cleared again the next
  night.
- **Who sees it.** Booking officers with **bookings view** see the card;
  **bookings edit** adds an **Edit** button on each guest. The hut leader
  running the stay sees the values on the lodge kiosk. The member who made the
  booking, the other guests, the booking and finance exports, reports, emails
  and Xero never see it.
- **Editing.** Click **Edit** on a guest, change the text (up to 500
  characters; clearing it removes the value) and **Save**. Saving is not a
  booking change: nothing is repriced, nobody is emailed and nothing goes to
  Xero. The audit log records that a guest's value was changed or cleared,
  never what it says.
- **What keeps it.** Changing dates, removing a guest, a waitlist promotion or
  arrival and departure at the lodge leave each guest's value exactly as it
  was. Correcting the spelling of a non-member's name, or naming a "Guest 3" or
  "School Child 3" placeholder, keeps the value; renaming a non-member to a
  different person — here or on a school's attendee list — clears it, because
  the note belonged to the person who left. Linking a placeholder to a member
  keeps a note already on it (an empty one is filled from their profile);
  linking a guest already named as somebody else replaces that person's note
  with the member's own profile value, or clears it while the field is off or
  the member has not yet agreed. An approval that swaps a held party keeps each
  person's own value and never moves one person's note onto somebody else.
  **Copy booking** starts a new stay, so its guests are copied afresh from
  their current profiles.

### Turn off all emails for one booking

Sometimes you are already dealing with a member directly — over the phone, in
person, or by a long email thread — and the club's automatic messages would
only confuse things. The **No emails** switch on a single booking stops the
system sending that member *anything* about it.

> **This is a promise you make, not one the system keeps.** Nothing withheld is
> ever sent later. If you turn the switch on and the booking is then cancelled,
> the member is never told about the cancellation by the club. Telling them is
> your job from that moment on.

1. Open the booking (click the status chip on its row in the table above).
2. In the **Admin tools** card, click **Turn off all emails**.
3. Read the dialog. It states the consequence plainly: no emails at all for
   this booking, including cancellation notices and payment reminders. Two
   extra warnings appear when they apply:
   - **the booking is holding a live waitlist offer.** The member was already
     emailed that offer and **can still accept it**, so do not reassign the
     bed. What they lose is the expiry warning and the confirmation if they
     do accept — so follow it up yourself.
   - **the booking is still waitlisted** (no offer made yet). While emails are
     off it is skipped when beds are handed out, so no offer is made at all.
     It shows no waitlist position and is not counted in anyone else's, so
     the members behind it move up; turning the switch off puts it back in its
     original place. The member's booking page says offers are paused, without
     saying why. Nothing about this appears in the withheld list later, because
     there is no offer to withhold — this dialog is the only place you are told.
4. Click **Yes — I will tell the member myself**. Nothing is saved until you
   do; **Cancel** leaves the booking exactly as it was.

While the switch is on:

- the booking shows a **red banner** listing what was actually withheld,
  grouped by kind with a count (so a week of chore-roster emails is one line
  reading "Chore Roster ×56" rather than 56 lines burying the cancellation
  underneath). Work down that list when you contact the member. Two kinds carry
  a link rather than information, and they need different things from you:
  the **split-guest payment link** was never generated at all, so clearing the
  switch is enough — it is re-sent automatically. The **chore roster** is not
  the same: the guest's old chore link was replaced before the email was
  withheld, so it no longer works, and nothing re-sends the new one. Clear the
  switch, then re-send the roster from the Roster page by hand;
- the banner also points at **Admin → Help & system → Email Deliverability**. The list covers
  messages the system *deliberately* withheld; a message that failed for some
  other reason shows up there instead, so check both before telling a member
  you have the full picture;
- every action that would normally ask "email the member about this?" stops
  asking and tells you emails are off instead;
- **account and security email is not affected.** Two-factor codes, password
  resets, magic-link sign-ins and email-change notices all still work. The
  switch is attached to the booking, never to the member's address;
- **admin alerts still reach you.** Payment failures, capacity warnings and the
  rest are unaffected;
- **the Xero invoice email is withheld too.** The invoice itself is still
  created in Xero and is unchanged — only the emailing stops, so send it from
  Xero by hand if the member needs it.

To undo it, click **Turn emails back on**. That takes no acknowledgement (a
stuck switch must always be clearable), but it does **not** re-send anything
that was withheld — which is why the banner keeps listing what was missed. It
stays on the booking after the switch is cleared, turning **amber** instead of
red: the messages are still ones the member never received. The one exception
says so on its line: "An earlier copy may already have arrived" means only a
second copy was withheld, after the app stopped while sending the first, so ask
the member whether they have it.

Both turning it on and turning it off are written to the
[Audit Log](audit-log.md), with who did it and when.

### The banner can appear without the switch

The withheld-emails banner lists messages the club **deliberately** held back,
and the switch is not the only thing that holds one back. When an officer books
on a member's behalf and chooses **Create without emailing**, that choice also
withholds the Xero invoice email for that one booking (see
[Book on Behalf](book.md)). So a booking whose **No emails** switch has never
been on can still show an amber banner with a single Xero invoice email on it.

Read the banner as what it says it is — these messages were not sent — rather
than as evidence the switch was used. The remedy is on the line itself, and for
an invoice email it is always the same: the invoice exists in Xero and is still
owed, nothing here re-sends it, and there is nothing to relay in its place.
Send that one invoice from Xero if the member should have it.

## Settings reference

The bookings list is a working queue, not a settings page. The controls below
are its filters and columns.

| Control | What it does | Default | Notes / constraints |
| --- | --- | --- | --- |
| Search member | Free-text match on member name or email | empty | Debounced; resets to page 1 |
| Status | Filter to one booking status | All | Values map to the booking state machine (see below) |
| Month | Filter to a single month | All months | Options span the current year ±1 |
| Payment | Filter by payment method | All payments | Stripe, Internet Banking, or No payment |
| More filters → Deleted | Show/hide soft-deleted bookings | Hide deleted | Include deleted or Deleted only |
| More filters → Xero | Filter by Xero invoice state | All Xero states | Invoice linked/missing, failed/partial/pending activity |
| More filters → Beds | Filter by bed-allocation state | All bed states | Only shown when the `bedAllocation` module is on |
| More filters → Changes | Filter by change/review state | All change states | Requires review, pending request, has modification, credit generated |
| More filters → Additional Payment | Bookings that still owe extra | All | "Still owing" |
| Updated / Check In / Check Out ranges | Date-range filters | empty | NZ date-only |
| Lodge | Filter by lodge | All lodges | Only shown when more than one active lodge exists |
| Reset | Restore search, filters, sort, and page | — | Keeps the selected lodge; disabled at the dataset defaults |
| + Create Booking | Open the Book on Behalf wizard | — | Disabled for view-only bookings roles |
| Booking page → Admin tools → Add to work party | Give a member the working-bee discount they forgot to tick: the booking is repriced and anything paid above the new total comes back in full, as club credit or, on a paid booking, a refund if you choose (to the card, or by bank transfer for Internet Banking, as on an ordinary change); a group organiser's payment goes back to the organiser | Shown only with the Work Parties module on | Needs bookings **edit**. No change fee. Never on your own or your family's booking (or a joiner's in a group you organise and pay for); another officer must. See [Work Parties](work-parties.md#add-an-existing-booking-to-a-work-party) |
| Booking page → Admin tools → Remove from work party | Take a booking off a work party it was added to by mistake: the booking is repriced without the discount and the difference is owed on the booking | Shown instead of Add on a booking that is on a work party | Needs bookings **edit**. No change fee. Credit already given and refunds already paid are left alone. See [Work Parties](work-parties.md#remove-a-booking-from-a-work-party) |
| Booking page → Admin tools → Cash / off-Xero payment | Record a payment made in cash or by a bank transfer that never reached Xero, or reverse one | — | Needs finance **edit** (not bookings edit). Never contacts Xero. Asks whether the money also covers any extra still owing from a later change. See the [Payments guide](payments.md) |

**Booking status chips** (shared with the rest of the app): Draft, Pending,
Payment Pending, Confirmed (Unpaid), Awaiting Review, Paid, Completed,
Cancelled, Bumped, Waitlisted, Waitlist Offered. The full set of transitions
lives in [`STATE_MACHINES.md`](../STATE_MACHINES.md#booking-lifecycle).

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| No bookings show | Filters are too narrow, or you are viewing the wrong month | Click **Reset**, then re-apply one filter at a time |
| A booking you expect is missing | It may be soft-deleted or in another lodge | Under **More filters** set Deleted to "Include deleted", and (multi-lodge) check the Lodge filter |
| A row shows a **Review** chip | The booking needs admin review (for example a minor without an adult) | Click the chip to open the [Booking Requests → Approvals](booking-requests.md) queue |
| A row shows a red **Money review** chip | The stored total has missing or disagreeing recorded parts | Open the booking and read the red warning and the current state in **Transaction History**; keep the amount under officer review rather than correcting it from today's rates |
| A row reads **Partly paid** with an amount due | A change raised the price after payment and the extra was never collected | Open the booking and work through the **Additional payment outstanding** panel |
| **Resend payment request email** says one was already sent | Someone — or the automatic reminder — emailed the member within the last hour | Wait for the hour to pass; the panel shows when the member was last emailed |
| **Resend payment request email** is refused for a silenced booking | The booking has the **No emails** switch on | Turn the switch off, or contact the member yourself |
| The Beds filter is missing | The bed-allocation module is off | Enable it under **Admin → Club settings → Modules** (`bedAllocation`) — see [`CONFIGURATION.md`](../../CONFIGURATION.md#module-controls-and-admin-modules) |
| **+ Create Booking** is greyed out | Your admin role can view bookings but not edit them | Ask a full admin to grant bookings edit access |
| A member says they never got a confirmation, reminder, or cancellation notice | The booking may have the **No emails** switch on — or, if it was booked on their behalf, the officer may have chosen **Create without emailing** | Open the booking; if the withheld-emails banner is there — **red** while emails are off, **amber** otherwise — it lists exactly what was held back and what to do about each one. Relay it, and check **Admin → Help & system → Email Deliverability** too for messages that failed for other reasons |
| **Turn off all emails** is greyed out | Your admin role can view bookings but not edit them | Ask a full admin to grant bookings edit access |
| A booking still shows the withheld-emails warning after emails were turned back on | Correct — turning the switch back on never re-sends anything | The banner is the record of what the member was never told; work through it with them |
| The withheld-emails banner lists a **Xero invoice email** on a booking whose **No emails** switch was never on | The officer who created it chose **Create without emailing**, which also withholds that one invoice email (#2929) | The invoice exists in Xero and is still owed. Nothing here re-sends it and there is nothing to relay — send that one invoice from Xero if the member should have it |
| The booking warns **No Xero invoice for this booking** | Raising the invoice in Xero failed, and the club has no invoice recorded against this booking, so nothing is asking the member to pay | The booking itself is fine — it has not been cancelled and no money has moved. Use the link on the warning to open this booking's Xero activity and retry the operation there. If the retry keeps failing, read the reason on the warning and fix what it names (most often a missing account or item mapping under **Xero Setup**) |
| The booking warns **Check Xero: this booking's invoice was left mid-flight** | The operation stopped part-way and never reported what happened — usually a worker that died mid-invoice, or one an officer reset out of a stuck **Running** state. The club cannot tell from here whether Xero holds an invoice for this booking | **Look in Xero first**, for an invoice against this booking. An operation still stuck part-way has to be reset on **Admin → Finance → Xero Sync → Operations** before it can be retried or resolved at all. If Xero already has an invoice, do not raise another — resolve the operation instead. Only if Xero has nothing should the invoice be raised again |
| The booking warns **Xero has the invoice, but not the payment** | The invoice was raised, but recording the club's payment against it did not finish, so Xero shows it as awaiting payment for money the club already holds | **Do not raise a second invoice.** Open this booking's Xero activity from the warning and retry — the retry records the missing payment against the invoice that already exists, it does not create another |
| The booking warns **Xero has the invoice, but the member was not sent it** | The invoice is in Xero and correct; Xero could not email it to the member | **Do not raise a second invoice**, and note that no **Retry** is offered here on purpose — retrying this one would record a payment against an invoice the member has not paid. Send the existing invoice from Xero, or contact the member yourself |
| The booking warns **Xero has the invoice; whether to email it could not be decided** | The invoice is in Xero, but the booking's **No emails** switch could not be read, so nothing was sent and nobody decided that it should not be | **Check the switch before you send anything.** If **No emails** is on, the club has deliberately silenced this booking and the invoice must not be emailed — relay it by hand only if that is right for the member. If the switch is off, send that one invoice from Xero. Either way, do not raise a second invoice |
| The booking warns **Xero has the invoice; this site is not cleared to email it** | The invoice is in Xero, but this installation's role is not confirmed, so nothing was transmitted to the member | Confirm the installation's role under environment safety (see [`CONFIGURATION.md`](../../CONFIGURATION.md)), then send that one invoice from Xero by hand. Do not raise a second invoice |
| The booking warns **The Xero invoice completed only in part** | Something did reach Xero, but a later step of the same operation did not finish | *Do not repeat the action.* Check the invoice in Xero first, then resolve the operation from this booking's Xero activity — the same rule as everywhere else on the [Xero Sync](xero.md) page. No **Retry** is offered here, on purpose |
| A **Xero invoice email** appears in the withheld-emails banner but the booking shows **no** Xero warning | Correct, and the distinction matters: the email was **withheld on purpose** — by the **No emails** switch, or by **Create without emailing**. Neither is a failure | Nothing is broken and there is nothing to retry. The invoice itself is in Xero. Relay it to the member by hand if they should have it. A warning only ever appears when something genuinely failed |
| On a copy of the real site, an invoice email appears **nowhere** — no warning, and nothing in the withheld-emails banner either | Correct. A non-production installation never asks Xero to email an invoice, and that is not recorded as a withheld email: nobody decided to silence the member, and on a copy there is no member to relay anything to. Only the server log notes it | Nothing to do. On the real site the same booking would email the member normally |
| The **Dietary/allergy information** card is missing | The field is switched off under **Member Fields**, or your admin role has no bookings access | Turn the field on (membership edit), or ask a full admin for bookings view access |
| The dietary card has no **Edit** buttons | Your role can view bookings but not edit them, or the booking is deleted | Ask a full admin for bookings edit access |
| Saving a dietary note says "This guest has changed since the page loaded" | Somebody changed who that row is for (a held request was approved, a placeholder was linked to a member, or an account was deleted) after you opened the page | Reload the booking and check which guest you are editing, then save again |
| A guest's dietary value is empty although their profile has one | The booking was made while the field was off, or the member added it to their profile after joining the booking | Expected — a booking copies the profile once, when the guest is added. Fill it in with **Edit** |
| A booking officer cannot see any of these warnings | The whole provider block on the Admin tools card is full-admin-only, and always has been | Ask a full admin to look, or grant full admin access |

## Related links

- Back to the [documentation hub](../README.md).
- Sibling guides: [Book on Behalf](book.md), [Booking Requests](booking-requests.md),
  [Bed Allocation](bed-allocation.md), [Waitlist](waitlist.md),
  [Payments](payments.md).
- Reference: the booking state machine in
  [`STATE_MACHINES.md`](../STATE_MACHINES.md#booking-lifecycle), the
  booking/payment flow in
  [`ARCHITECTURE.md`](../ARCHITECTURE.md#booking-and-payment-flow), and the
  status list in [`ARCHITECTURE.md`](../ARCHITECTURE.md#booking-statuses).
