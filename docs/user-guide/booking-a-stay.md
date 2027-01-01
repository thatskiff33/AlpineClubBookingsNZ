# Booking a stay

Audience: Member, Guest

## What it is

The booking wizard where you choose your lodge nights, add everyone in your
party, and confirm. Members start at **Book** in the top navigation (`/book`).
Whether someone without a login can stay at all is the club's own decision (see
[Guests without a login](#guests-without-a-login) below). The wizard runs in four
steps — **1. Select Dates → 2. Add Guests → 3. Review & Confirm → 4. Pay** — and
the last step becomes **Admin Review** for a booking that needs committee
sign-off (for example one that includes minors).

To book at **member rates** your membership subscription must be paid up. The
full booking state machine is in
[`STATE_MACHINES.md`](../STATE_MACHINES.md#booking-lifecycle).

Your unfinished booking stays in this browser tab when you visit your profile
or refresh the page. Return to **Book** to continue with your lodge, dates,
party and notes. Prices and family details are checked again. If you edit the
guests while the family list loads, you stay on that step until you press
**Continue**. Choose your payment method again at the review step. If the dates
are no longer valid, choose new ones; your party stays. If the dates could not be checked, choose the
same ones again and each guest's own nights are kept. Use **Start again** to discard restored work.
The calendar waits a moment while saved work is brought back. If it cannot be, the page
says so: press **Try again**, or choose dates to start a new booking in its place.
Submitting, joining the waitlist, saving a draft, sending an exception request
or signing out clears it, and closing the tab normally removes the saved copy.
It is not a confirmed booking.

## When you'd use it

- You want to stay at the lodge on specific nights.
- You are bringing family or friends — some members, some not.
- You are organising a trip and want others to book their own beds on the same
  dates (a group trip).
- The nights you want are full and you want to join the waitlist instead (see
  [The waitlist & offers](waitlist-and-offers.md)).

## Step-by-step

### 1. Select your dates

1. Click **Book** in the top navigation (`/book`). The wizard opens on **Select
   Dates**.

   ![The Book a Stay wizard step 1 showing the four-step cue and a month calendar with each night colour-coded by how full it is](../images/public/member-book.png)

2. Pick your **check-in** date, then your **check-out** date. Nights are NZ
   date-only lodge nights — a stay of "7 Sept — 9 Sept" is two nights (the 7th
   and the 8th).
3. Each night on the calendar is colour-coded by availability, with a legend
   below it: **Available** (more than 15 beds free), **Filling** (6–15 beds),
   **Nearly full** (1–5 beds), and **Full**. A small season marker (e.g. "W
   Winter 2026") shows which season's rates apply — rates differ by season.
   A night marked **?** has not loaded its availability yet. If a month could
   not be loaded — usually a weak signal — the calendar says so above the dates
   with a **Try again** button. You can still pick **?** nights; the lodge is
   re-checked when you submit, and nothing is booked or charged until then.
   When you choose your check-out date, the wizard checks the free beds and the
   booking rules before it opens **Add Guests**. If either check cannot be made,
   it says which one and stays on your dates: choose them again to carry on.
4. If the nights you want are **Full**, you can join the waitlist instead of
   booking — see [The waitlist & offers](waitlist-and-offers.md).
5. Coming to a **working bee**? Open it from the **Work Parties** card on your
   dashboard and choose **Join Work Party**. The wizard opens with its nights,
   its lodge and "I am attending a working bee" already filled in; you still add
   your guests and pay as usual. See
   [Work Parties](../guides/work-parties.md#members-join-a-work-party).

### 2. Add your guests

1. Continue to **Add Guests**. **You are added to the party by default** — you
   can remove yourself if you are booking only for others.
2. Add each guest. A guest who is another club member can be added as a **member
   guest** (member rate, their own bed held). A guest who is not a member is a
   **non-member guest** (non-member rate).
3. If you type a non-member guest whose name matches someone in your own family
   group who can be booked as a linked member, the wizard offers a one-click
   **Add as member guest** suggestion — a suggestion only, never forced. Taking
   it books them at the member rate with a bed held (no provisional hold).
4. If the name you type is **exactly** the name of one of **your own recorded
   dependants**, that is not a suggestion but a question you have to answer
   before you can go on. Your dependant is a member of the club and should have a
   bed held at the member rate; booked as a guest they may instead be held
   provisionally, depending on how far ahead you are booking — no bed reserved
   until the booking is confirmed and paid closer to your stay, and members have
   priority if the lodge fills. So the wizard asks which person you mean:

   - **This is my dependant** — they move onto the member side of the party. If
     they cannot be added from this screen yet, it says what has to happen
     first, and who can do it: sometimes that is something you finish in your
     own profile, and sometimes it is the club, because a dependant can be
     recorded as yours without being in your family group.
   - **This is a different person with the same name** — the guest stays a
     guest. You are asked once per dependant, so if two of your dependants share
     a name you answer for each of them; and because the question is about the
     name, answering once covers every guest on the booking with that name.

   The club only ever compares what you type against **your own** recorded
   dependants, and only when the name matches exactly. It never searches other
   families or the membership list, so this cannot be used to find out whether
   somebody is a member.

   Your answer is used to let this booking go through, and is **not** kept as a
   record afterwards. If you want the club to know about it, say so in the notes
   or tell them.
5. **Adding another member who is not in your family group** (only if your club
   has turned this on): a **+ Add Member Guest** button sits beside **+ Add
   Non-Member Guest**. Most clubs ask you for the person's **exact email
   address** — the one the club has for them — because the club does not list its
   members here. Type it in and press **Find**. If more than one member uses that
   address (a household), you pick the right person from a short list showing
   their name and age group and nothing else. Some clubs also turn on searching
   by **name**, in which case the same box takes either a name or an address; the
   admin who turns that on is told, in plain words, that it makes the club's
   member list browsable to anyone who can start a booking.

   Two things worth knowing before you add someone:

   - **They can see the booking straight away**, including the other guests'
     names, from the moment you add them — before they have said yes.
   - **Their answer covers the whole booking**, including changes you make later.
     If you move the dates, you are not asked again.

   If the club cannot add that person, you get one short sentence saying so and
   no reason. That is deliberate: the club will not tell one member about
   another's bookings, subscription or details. If you think it is wrong, ask
   them directly, or ask the club.
6. **Make this a group trip** (optional): tick it if you want other people to
   book their **own** beds on the same dates. You choose whether each person pays
   their own bill or you pay one combined bill, and you get a join code/link to
   share. If you pay one combined bill, anyone who joins after you have paid,
   or who was not on the bill you paid, books and pays for their own beds; you
   are never charged for them. Full detail is in
   [`UX_FLOW_MAP.md`](../UX_FLOW_MAP.md) (the "Group trip organiser" journey).
7. Press **Continue** to work out the price. If you change the guests, or go
   back a step, while it says "Calculating price...", that price is dropped:
   press **Continue** again when the party and dates are right.

### 3. Review, confirm, and the hold policies

Step 3, **Review & Confirm**, shows your nights, your party, and the quote in
the club's currency before you commit. Just above the Confirm / **Continue to Payment**
button, a **Cancellation and refunds** box shows the club's current
cancellation schedule for your lodge and check-in: how much of what you pay
comes back if you later cancel, depending on how close to check-in you cancel.
The exact amount is shown when you start a cancellation, and the schedule is the
club's current one, so if the club changes it later, a later cancellation uses
the new terms. If the schedule cannot be loaded, the box says to ask the club
instead; you can still book.

What happens to any **non-member guests** depends on
which of two booking policies your club runs. Operators call these policies
*First Paid, First In* and *Members First*, but you will **not** see those names
anywhere in the wizard — you only see their effect:

- **When First Paid, First In applies** (or when your stay is already inside the
  club's hold window): your whole party — members and non-members alike — is
  booked together and goes straight to normal payment. The submit button reads
  **Continue to Payment** when money is due.
- **When Members First applies** (your stay is far enough out that an enabled
  Members First hold will actually be created): your **member** places are booked
  and charged now, while your **non-member** guests are held **provisionally** — no
  bed is reserved for them yet. The review step spells this out (a "provisional
  guests" note): which guests are provisional, that today's charge covers only
  the member places, the separate guest-portion amount, and that it is "because
  your stay is more than N hold-days away". You also see a **"Only book if my
  guests can come"** choice, so you are never forced to take a member-only place
  if your guests might be bumped.

Under a Members First split, your non-member guests' portion is **auto-charged to
the same card around the hold deadline** if beds remain — otherwise those guests
are bumped and only your own place stands. Your booking-confirmed email repeats
the same provisional-guests note. See
[Paying for your stay](paying-for-your-stay.md#split-charges-for-non-member-guests)
for the money side, and the
[booking lifecycle](../STATE_MACHINES.md#booking-lifecycle) for the states.

**Promo codes on the review step.** Any promo codes assigned to you appear as
chips. So do your **family guests'** codes, grouped under each guest's name and
marked "applies to *name* only", because a guest's code only discounts that
guest's nights. Nothing is applied until you press a chip or type a code. If
your club allows several codes on one booking you can add more than one and
use **Move earlier** / **Move later** to choose their order — where two codes
could cover the same night, the earlier one does — and the summary shows one
line per code. Such a club also lets a working-bee discount sit beside your
codes: it covers its own nights first. A guest from outside your family only
gets their codes offered after the booking exists and they are confirmed (they
accepted their place, your club only tells them, or an officer added them); you
will then see them when you edit the booking. You only ever see a code and what
it gives.

**If you change the booking after adding a code or credit.** Going back and
changing your guests, dates or lodge takes your promo codes off and unticks
**Apply credit to this booking**, because both were worked out for the booking
as it was. The review step then opens at a note that names each code that came
off and says if credit was unticked. Apply the code and tick the box again if you
still want them; each part of the note goes as you do.

**If the club can't take the booking as it stands**, pressing the button moves
the page up to a message saying why, with a button to fix it where there is one
(complete a guest's details, open the clashing booking, pay a subscription). If
a Booking Officer could allow it, the message links down to the request form.
If the lodge filled up while you were reviewing, you are taken to an offer to
join the waitlist instead. The same happens when Continue is stopped on the
guests step, for example because a guest has no name yet.

**If you go back and change something before the answer comes**, the answer is
about the booking you pressed the button for, not the changed one. A refusal
says which guests and dates it is about and leaves your change alone, and no
waitlist offer is made for the changed booking. If the booking was made, it opens
and says it is the one you confirmed: your change is not part of it.

**If the answer takes a few minutes**, open **My Bookings** in the same tab
to check before trying again. If the booking is not there, press **New Booking**
there: your booking comes back, unless the page said it is not kept. If you leave Book a Stay for another club page
and the answer arrives there, a notice tells you about a refusal or a booking
awaiting card payment. Open the booking in **My Bookings** to pay. If you
asked a Booking Officer and got no answer, check **My booking-rule requests**
there before sending the request again.

### 4. Pay (or wait for review)

- If money is due and you are paying by card, the **Pay** step takes payment
  inside the wizard. If you close the wizard before paying, it is safe: your
  booking page keeps a **Complete Payment** card and an amber "Payment required"
  banner so you can finish later.
- If your booking needs committee sign-off, step 4 reads **Admin Review** instead
  and no payment is taken until it is approved.
- If your party has children and no adult, the review step asks you for a short
  reason before you can confirm, and the booking goes to an officer for review.
  An adult from another family who still has to agree to come does not count as
  the adult yet, so children plus such a guest are asked for a reason too. At a
  club where added members are told rather than asked, they count straight
  away.

Paying by card versus by internet banking is covered in
[Paying for your stay](paying-for-your-stay.md).

### After you book: My Bookings

Your bookings live at **My Bookings** (`/bookings`), sortable by start date and
filterable by status. If your club has more than one lodge, each booking shows
its lodge under the dates, as the dashboard's Next Stay, draft and Recent
Bookings rows do; in a one-lodge club the lists look as before, except that a
booking still at a lodge the club has stopped using shows that lodge's name. The
booking's own page always names its lodge.

Emails about one of your bookings take you straight to that booking's detail
page when you are signed in and allowed to open it. If an email is sent to a
public contact who does not have a login, its secure payment, quote, or response
link still works as described in that email; it is not replaced with a sign-in
link the recipient cannot use.

![The My Bookings list showing two bookings, one with a Waitlist Offered badge and one with a Payment Pending badge, each with dates, guest count, and price](../images/public/member-bookings.png)

A provisional non-member guest created by a Members First split appears as an
**indented sub-row nested inside its parent member booking** — one card carrying
both the parent's and the guest's own status badges. They stay together once the
guest is confirmed and paid for, and are no longer called provisional. Open the booking to see a
**Your non-member guests** section listing each guest, their status, dates,
count, and amount. Your dashboard's **Next Stay** card also shows a "how full for
your dates" occupancy meter.

### Additional money after a booking change

Open the booking to see **Additional payment outstanding** near its confirmation.
An extra card payment links to your **Additional Payment** card. An extra bank
transfer shows the remaining amount on each supplementary invoice, the invoice
number to use as the payment reference, and the time it was checked. Use the
bank details on that invoice. A finished stay can still have an amount to pay.

The card amount and pay link appear once the current payment details are loaded.
If that payment was already made or is processing, the page says so. When current
details are unavailable, an amount from the club's records is labelled as such.

If there are several invoices, each keeps its own amount and instructions.
**Check more invoices** checks the next group; the amounts already shown are
dated observations, rather than a current combined total. Nothing refreshes
automatically. If an amount or its instructions cannot yet be confirmed, check
the booking again or contact the club. A withdrawn invoice may have a replacement;
it does not mean the club waived the money.

If checking more invoices fails, you can ask the page to check payment information again.
Until that succeeds, any earlier card amount is labelled as last checked and
payment controls wait for revalidation. Use **Check current payment information**
or **Reload this booking** to try again.

### A booking the club saved for you

Sometimes the booking is already made when you sign in. Someone at the club can
make a booking **on your behalf** and leave the payment to you — you will see it
in your **Draft Bookings** card on the dashboard, labelled **"Saved for you by
the club"**, with a **Review & pay** button.

Open it, check the dates and who is on it, and pay. **Paying is what confirms
it** — nobody has to come back to the club. Two things to know:

- **This still works when your subscription is unpaid.** If your club stops
  members with an unpaid subscription from booking, that stops you *starting* a
  booking of your own. It has never stopped you paying for one the club saved for
  you — the hut fee for the stay and your subscription are two different debts,
  and the subscription is still owed.
- **Pay it within 72 hours.** An unpaid draft is **removed** three days after it
  is saved — deleted rather than cancelled, so there is nothing left to open and
  the booking has to be made again. Nothing is emailed about a draft, so if the
  club told you one is waiting, do not leave it.

If the booking comes to **$0** there is nothing for you to pay and no payment
step appears — ask the club to confirm that one for you.

## Guests without a login

**Whether the club hosts non-members, and on what terms, is set by the club — not
by this website.** Many clubs only take non-members as guests accompanied by a
member, if at all. Before you plan a stay, read the club's own FAQ, rules, or
policy pages (look in the site menu or footer) or ask through the club's contact
page.

There are two paths that need no login. Neither is an open invitation to book —
both are requests the club reviews and can decline:

- **Request a guest booking** — the request form is **not linked from the
  sign-in page, or from any other page you can browse to**. The club sends its
  direct link to a guest it has agreed to host (its admins copy that link from
  the Booking Requests area); the only other way back to it is the **Book these
  dates again** button on a payment link the club emailed you for an earlier
  stay. Once your request is in, the club replies with a secure quote link. You
  open it to review the price, options, and expiry, then **accept**, **cancel**,
  **ask a question**, or **request changes**. Accepting is how a guest confirms;
  the quote states when it expires.
- **Request a school group booking** — for a school or organisation trip, still
  linked from the sign-in page (`/login`). The club prices it and, closer to
  check-in, emails you a secure link to confirm each attendee's name for the
  lodge roster.

These flows are the "Public quote requester" and "School contact" journeys in
[`UX_FLOW_MAP.md`](../UX_FLOW_MAP.md); operators handle them with the
[Booking Requests](../guides/booking-requests.md) guide.

## What it costs / what to expect

| Thing | What to expect |
| --- | --- |
| Member rate | Available only while your membership subscription is paid up |
| Nights | NZ date-only lodge nights; the season sets the per-night rate |
| Capacity | A **Full** night cannot be booked — join the waitlist instead |
| One booking per member per night | You cannot hold two overlapping bookings for the same member night |
| Minimum stay | Some periods enforce a minimum number of nights (a club policy). If your dates fall short you can ask a Booking Officer to allow it — see below |
| Non-member guests (Members First) | Held provisionally, charged around the hold deadline, bumped if no bed remains |
| Non-member guests (First Paid, First In) | Booked and paid with the rest of the party |
| Group trip | Each joiner holds their own bed; you choose each-pays-own or you pay one bill |
| Dietary/allergy notes | If your club collects them, each member you add to a booking — you included — brings the note from their own profile, copied once for this stay. The booking form does not ask for them. To change a note for this trip only, or to add one for a guest without a login, contact the club: booking officers can edit the stay's copy without touching anyone's profile. Only booking officers and the hut leader running the stay see them |
| Naming your party | Where a booking was set up from a headcount rather than a list of names — a whole-lodge or a school/organisation booking — the club emails you as check-in approaches asking you to fill the real names in, more often in the last couple of days. The names are what the lodge chore list and arrival roster print. Renaming somebody does not change their age group or the price. **It never holds up your stay:** come whether or not you got to it, and tell the lodge on arrival |

Prices are shown in the club's currency (formatted from the cents the club stores). The
policies behind minimum stay, group discount, and cancellation are set by the
club — see the operator [Booking Policies](../guides/booking-policies.md) guide
and [`booking-dates-and-capacity.md`](../invariants/booking-dates-and-capacity.md).

### Asking to be let past a booking rule

Two club rules can be waived, one booking at a time, by a Booking Officer: a
**minimum stay**, and the requirement that an **adult member is present** for
non-member guests. When one of those stops you, the wizard and the edit screen
explain which rule it is and which nights it affects, rather than giving you a
bare refusal — and offer you a **Request Booking Officer approval** step.

You can do the whole thing yourself, without phoning the club.

#### Asking

The step appears in two places, and only when the rule that stopped you is one an
officer can actually waive:

- on the **booking wizard**, when you confirm a stay the club's rules do not
  allow; and
- on the **edit screen** of a booking you already have, when a change you try to
  save is stopped the same way.

It never appears for something nobody can waive — a **full** lodge, dates in the
past, a night you are already booked on, a guest you do not have authority over, or
a missing consent. Those need a different fix, and the screen says what it is.

Before you send it you see exactly what a Booking Officer will decide: the lodge,
the nights, every guest and the nights they are down for, the guest nights that
adds up to, the price for it, and the rule (or rules) you are asking to be let
past. **Say why you are asking** — that is required, and it is what the officer
reads first. The screen also states two things plainly, because both are true:
sending a request books nothing and confirms nothing, and Booking Officers allow
exceptions **at their discretion**, so there is no guarantee.

#### While you wait

- **Nothing is booked and nothing is charged.** If the request is on an existing
  booking, that booking is untouched until an officer says yes.
- **Beds.** A request for a booking you have not made yet **never holds beds** —
  availability is checked again when an officer reviews it, and a full lodge means
  it cannot be approved. A request to change an existing booking holds only the
  *extra* beds the change needs, and only if the club set the rule up that way; the
  screen tells you which of those applies to your own request rather than making a
  general promise. Approval can never put the lodge over capacity, and approval is
  not itself a reservation: the booking an approval creates holds no beds until you
  pay it.
- If nothing is held, the lodge can fill up before a decision. Your request then
  says **"Waiting — the lodge was full"** rather than sitting silently: an officer
  has looked, there was no room, and it stays open in case space frees up.

#### Tracking, withdrawing and replacing

**My Bookings** carries a **My booking-rule requests** section listing every
request you have raised — with the exact proposal, what you told the officer, what
the officer told you, whether any beds are held, and a link to the booking once an
approval has created one. Each one reads as one of:

| It says | It means |
| --- | --- |
| With the Booking Officer | Sent, nobody has decided yet |
| Waiting — the lodge was full | An officer tried to apply it and there was no room |
| Approved and booked | Approved *and* applied — there is a real booking behind it |
| Not approved | An officer decided against it, with their reason |
| Withdrawn by you | You closed it; nothing was booked or changed |
| Replaced by a newer request | You sent a corrected version instead |
| Lapsed | Nobody decided it before its hold ran out; you can ask again |

While a request is still open you can **Withdraw** it, or **Replace it with a
corrected request**. A request cannot be edited once it is sent — a Booking Officer
decides the exact proposal you submitted, so changing the dates, the guests or
anything else material means replacing it. Replace takes you back to the screen
that built it, and the old request is closed as replaced when the new one is sent.

Use **Replace** whenever you are switching an existing ask to different dates or a
different party. Sending a fresh request from the wizard instead does *not* close
the old one: the club caps you at one open request per identical proposal (new
bookings) and one per booking (changes), so two different date ranges are two live
requests, and an officer can approve them independently. That is two bookings, or a
new booking plus a change, and both are yours to pay for. If you already have one
open and just want to move it, replace it.

#### When it is decided

When an officer approves, the thing you asked for happens straight away: the
booking is created, or the change is applied. If it was a new booking, you get an
email telling you it was approved, what is left to pay (if anything), and whether
your beds are held while it waits. Usually they are not held until you pay, so pay
from your account straight away. Your request row says the same thing: it reads
"not holding any beds yet" until the booking holds them, and then changes to
"holding its beds". If that booking is later cancelled, or lapses because it was
never paid, the row says it is no longer live and stops telling you to pay it. If it
was a change to a booking you already had, you get the
usual "your booking was changed" email and the row says the change has been applied.

If a Booking Officer says no, you get an email too: their reason, the nights it was
about, and confirmation that nothing was booked and any beds the request was holding
have gone back into the pool. You can then ask again with different dates or a
different party. Either way the officer's explanation is on your request in
**My booking-rule requests** as well as in the email.

## Troubleshooting

| Symptom | Why it happens | What to do |
| --- | --- | --- |
| The nights you want are greyed out or "Full" | No beds free on those nights | Pick other nights, or join the [waitlist](waitlist-and-offers.md) |
| "The free beds for these dates could not be checked", or the same about the booking rules | The connection dropped, or the site answered with an error, while your dates were being checked. **Add Guests** stays closed because nobody knows yet whether the dates are free or allowed. Nothing has been booked | Check your connection, then choose the dates again, both check-in and check-out. If it keeps happening, reload the page |
| "We could not check the free beds for these dates, because too many checks were made in a short time" | Many dates were checked within a minute from your internet connection, which other people may share. The same message can name the booking rules | Wait a minute, then choose the dates again |
| You are quoted the non-member rate | Your membership subscription is not paid up | Check your [subscription status](your-account.md#account-information); pay it, then re-quote |
| "You already have a booking for these nights" | A member cannot double-book the same night | Open the existing booking from **My Bookings** and [change it](changing-or-cancelling-a-booking.md) instead |
| The stay is blocked by a minimum-stay rule | That period has a minimum number of nights | Extend your stay to meet the minimum, or use **Request Booking Officer approval** to ask to be let past it (see [above](#asking-to-be-let-past-a-booking-rule)) |
| "The service response could not be read…" after pressing **Continue to Payment**, **Join Waitlist** or **Save as Draft** | The connection dropped, or the club's server sent an error page, before the reply reached you. The booking, waitlist place or draft may still have been made — and any account credit you applied used on it | Open **My Bookings** in another tab first. If it is there, carry on from it; if not, press the same button again — what you entered is still on screen, and if the first press did make the booking after all you are taken to that one, not a second. That protection needs the site to be open at a secure (https) address. After closing the tab, signing out, pressing **Start again**, sending a request to a Booking Officer, or leaving or reloading a page that replaces a request, only **My Bookings** can tell you |
| "An earlier press on this page already made a booking for …" (or saved a draft, or joined the waitlist) | The first press did go through, its reply never reached you, and this press was not the same: the party, dates, price or options have changed, or you pressed a different button | Press **Open that booking** to check it. If you do want a second, separate booking, press the button again |
| "An earlier press on this page went through, but what it made has since been cancelled" (or removed, or changed) | The booking, waitlist place or draft an earlier press made is no longer as you left it | If it was changed it still stands: press **Open that booking** to check it. To make a new one, press the button again |
| "The page has changed since you tried to make a booking for …" (or save a draft, join the waitlist or send a request) | You went back a step, changed the booking or went to another page before the answer came. The message is about the earlier booking, and the buttons now act on what the page shows | Read what it says about the earlier booking. If it could not confirm whether that booking was made, open **My Bookings** to check first. Otherwise carry on with your change |
| "Still waiting for an answer about the earlier booking for …" (or draft) under the review | You moved on before the page had an answer, and one press is dealt with at a time | Wait for it. If nothing comes within a few minutes, open **My Bookings** in the same tab to see whether it was made. If it was not, press **New Booking** there: your changed booking comes back, with its price worked out again. The message says so if what you changed is not kept, as when you are replacing a request; then you have to enter it again. Do not reload instead if you came from **Join Work Party**: that starts the work party's booking afresh |
| "This is the booking you confirmed for …" (or the draft you saved, or the one you asked for with **Join Waitlist**) | It was made as it stood when you pressed the button. Anything you changed after that was not saved | To change it, choose **Edit Booking** on its own page. If that is not offered, cancel it and book again, or contact the club |
| You paid but the booking still says "Payment required" | The card step was closed before payment finished | Open the booking and use its **Complete Payment** card |
| Your non-member guests show as provisional | Your club runs the *Members First* policy (a name you never see in the wizard) and a hold applies to your stay | This is expected — their bed is charged/confirmed around the hold deadline; see [Paying](paying-for-your-stay.md#split-charges-for-non-member-guests) |
| **Book** refuses you because your subscription is unpaid, but you need a bed | The block stops you *starting* a booking; it does not stop you paying for one | Ask the club to make the booking for you and save it — it lands in your drafts and you pay it yourself (see [above](#a-booking-the-club-saved-for-you)) |
| A draft the club saved for you has disappeared | Unpaid drafts are removed 72 hours after they are saved | Ask the club to make it again, and either pay within three days or ask them to confirm it for you |

## Related links

- Back to the [Member & Guest Guide](README.md) and the
  [documentation hub](../README.md).
- Sibling guides: [Paying for your stay](paying-for-your-stay.md),
  [The waitlist & offers](waitlist-and-offers.md),
  [Changing or cancelling a booking](changing-or-cancelling-a-booking.md).
- Reference: the [booking lifecycle](../STATE_MACHINES.md#booking-lifecycle), the
  [booking dates & capacity invariants](../invariants/booking-dates-and-capacity.md),
  and the [UX flow map](../UX_FLOW_MAP.md).
