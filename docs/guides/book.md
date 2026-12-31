# Book on Behalf

Audience: Operator

## What it is

A guided wizard that lets an admin create a booking *for* someone — an existing
member, or a non-member walk-in/phone guest entered inline — without the member
having to log in and book themselves. It walks you through choosing the owner,
picking dates, adding guests, and confirming, and it can email the member (or
not) at the end. Find it at **Admin → Bookings → Book on Behalf**
(`/admin/booking-desk/book`), or via **+ Create Booking** on the [Bookings](bookings.md) list.

Admin bookings created here bypass the member-facing minimum-stay rules and can
exceed live availability up to the lodge's hard capacity (you confirm any
over-capacity override at the final step). Money is integer cents; dates are NZ
date-only lodge nights. The behaviour and its guardrails are documented in
[`CONFIGURATION.md`](../../CONFIGURATION.md#book-on-behalf).

## When you'd use it

- A member phones or emails to ask you to make a booking for them.
- A non-member walk-in or phone guest wants a bed and has no login.
- You need to record a stay that already happened (a retroactive booking, up to
  365 days back).
- You want to apply account credit or a promo code to a booking as you create
  it.

Not for future stays a moving-in club has **already been paid for** in its old
system: Book on Behalf prices at today's rates and can raise a new invoice.
Bring those across with
[Import Paid Bookings](moving-in.md#7-future-bookings-import-prepaid-stays),
which stores each at the amount paid and sends nothing.

## Step-by-step

### Choose who the booking is for

1. Go to **Admin → Bookings → Book on Behalf**. If your admin role is
   view-only for bookings you will see a notice that you cannot create
   bookings; the action buttons are disabled.
2. Choose the owner type with the two buttons: **Existing member** or
   **Non-member booking**.

   ![Book on Behalf page: Existing member / Non-member booking toggle and the member search box](../images/admin/admin-book.png)

3. **Existing member:** type at least two characters of a name or email into
   **Search for a member to book on behalf of**, then pick the member from the
   dropdown. A confirmation card shows "Booking on behalf of: {name}" with a
   **Change** button.
4. **Non-member booking:** fill in **First name**, **Last name**, **Email**
   (or tick **No email address** for a phone/walk-in guest), and optional
   **Phone**. The form suggests existing contacts so you can reuse one instead
   of creating a duplicate. These guests are billed at non-member rates and are
   never sent login emails.

### Step 1 — Select Dates

1. If the club runs more than one lodge, pick the lodge first (switching resets
   the dates and pricing).
2. To record a past stay, tick **Record a past stay (retroactive booking)**
   (allowed up to 365 days back).
3. Choose the check-in and check-out dates on the calendar. The stay covers
   the nights from check-in up to — but not including — the check-out date,
   which is the departure morning, not a stayed night. As an admin you are not
   blocked by member minimum-stay rules.
4. A night marked **?** has not loaded its availability. If a month could not be
   loaded, the calendar says so above the dates with a **Try again** button. You
   can still pick **?** nights: Step 2 warns you if the beds for those dates
   run short, and an over-capacity booking needs your confirmation at the end.
5. The page checks the free beds for the dates you pick before it opens Step 2.
   If that check fails, it says so and stays here: choose the dates again.

### Step 2 — Add Guests

1. Use the **Quick add {name}'s family members** chips to add the member and any
   family in one click, or add guests manually in the guest form.
2. If the booking exceeds the beds available for those dates, an orange banner
   warns you — you can still continue and confirm the over-capacity override at
   the end.
3. Click **Continue** to price the booking.

**If a guest you type has the same name as one of the member's own dependants,
you are asked which person it is.** The club records who somebody's dependants
are, and a dependant belongs on the member side of the party: a bed at the
member rate. Typed as an ordinary guest they may instead be held provisionally —
no bed reserved until the booking is confirmed and paid, bumpable if the lodge
fills, invoiced separately at non-member rates. The person that happens to is
usually a child, and their parent is not at the screen to notice, so the page
will not go on until you say which person you mean:

- **This is {name}'s dependant — book them as a member** moves the row onto the
  member side. It is offered when that dependant is in the member's family
  group; when they are not, the page says to put them in it under **Membership**
  first, because that is what this screen adds members from.
- **This is a different person with the same name** leaves them as a guest. You
  answer once per dependant, and because the question is about the name,
  answering once covers every guest on the booking with that name.

Only the **selected member's** own recorded dependants are ever compared, and
only on an exact name match. Nothing here searches other families or the
membership list. The answer is checked again when the booking is created, and is
not kept as a record afterwards — if it matters, put it in the booking notes.

**Member guests are added after saving, from the booking's edit panel.** With
the **Member guests** module on, a member from outside the owner's family group
can be put on a booking — but there is no **+ Add Member Guest** button on this
page. Create the booking with the owner's own family and any non-member guests
first, then open it from **Bookings**, click **Edit**, and use **+ Add Member
Guest** there.

The reason is worth knowing rather than guessing at: the officer's member finder
is scoped to a booking, so that the lookup can be gated and audited against a
booking that exists. During creation there is no booking to scope it to. Adding
the member guest from the edit panel does exactly the same thing — the same
consent record naming you, and the same email to the member — one step later.
The member guide's *Being added to a booking by another member* page describes
what that member receives.

### Step 3 — Review & Confirm

1. Check the **Booking Summary** (dates, nights, guests, and per-guest prices).
   If the member has account credit, tick **Apply credit to this booking** to
   use it. Add a promo code with the promo field if you have one. If you then
   go back and change the guests, the dates or the lodge, the code comes off and
   the credit box is unticked, because both were worked out for the booking as it
   was. The step opens at a note that says what came off; apply the code and
   tick the box again if the booking should still have them. Members booking for
   themselves on **Book a Stay** (`/book`) get the same note at the top of their
   own review step.
2. Add optional **Notes** and an **Expected Arrival Time** if relevant. The
   arrival time is **information only** — it tells the hut leader roughly when
   to expect people, and it appears on the lodge kiosk and on the lobby display
   wall. It does **not** change the booking's dates, what is charged, or who is
   put on the chore roster: a guest night runs midday to midday, so a guest is
   on the roster for their check-out morning regardless of any time recorded
   here. Someone who wants to leave early talks to the hut leader. The dropdown
   runs from 6:00 AM to 11:00 PM on the hour and half hour; the system accepts
   any half hour of the day, so an out-of-hours arrival can still be recorded
   through the API or just mentioned to the hut leader. If the
   booking has a child, youth or infant on a night with no adult staying, the
   page lists those nights after you press the button and asks for a reason
   before it books. The club can turn this off on
   [Booking Policies](booking-policies.md#adult-member-hosting).
3. If Internet Banking is enabled and there is money to pay, choose the
   **Payment method** (Card or Internet Banking).
4. Click **Confirm Booking** (or **Save as Draft** to hold it without
   confirming). Over-capacity bookings must be confirmed with the explicit
   over-capacity button and cannot be saved as drafts. A booking that also has
   non-member guests on nights with no adult member staying needs a reason as
   well. If the same booking also has a child with no adult, one reason answers
   both. Otherwise the page asks one question at a time, and remembers your answer to the
   first while you answer the second.
5. In the **Email the member about this booking?** dialog, choose **Create and
   email member** or **Create without emailing**. Your choice is recorded in the
   audit log.

   Choosing **Create without emailing** also stops Xero emailing the invoice
   for this booking on the Internet Banking path. The invoice is still raised
   in Xero and the member still owes it — only the email is held back, and the
   booking page lists it among the messages that were withheld. If you decide
   the member should have it after all, send that one invoice from Xero;
   nothing here re-sends it.

   This is a one-off for this booking creation and nothing more. It does not
   turn on the booking's **No emails** switch, does not change the member's
   address in Xero, and does not stop any later reminder, change or
   cancellation email.

### Leave it for the member to pay: Save as Draft

**Save as Draft** creates the booking but does not take any money. The member
signs in, opens it, and pays for it themselves — and *paying* is what confirms
the booking, so nobody has to come back to you.

When a **member** saves their own draft and a child in it has a night with no
adult, it goes to an officer first. If the lodge has room it holds its beds while
it waits. If the lodge is full it holds none, the member's booking page says so,
and it is removed after 72 hours like any other draft. When you save such a draft
for a member you are asked for a reason, and it is then approved in your name and
does not wait.

Three things are worth knowing before you use it:

- **It works for a member you have locked out.** If your club stops unpaid
  members from booking (see [Subscription Lockout](subscription-lockout.md)),
  that stops them *starting* a booking. It has never stopped them paying for one
  you made for them. So a member who owes their subscription and needs a bed this
  weekend can be booked in this way, and they settle the hut fee themselves. Their
  subscription is a separate debt and is still owed.
- **The member sees it.** It appears on their dashboard as a draft labelled
  "Saved for you by the club", with a **Review & pay** button. There is no
  automatic email about a draft, so tell them it is waiting.
- **Drafts are removed after 72 hours.** An unpaid draft is deleted, not
  cancelled — after that there is nothing to pay and the booking has to be made
  again. If the member cannot pay within three days, confirm the booking instead
  and chase the money the usual way.

**A non-member owner with no login can never pick a draft up.** The wizard also
books a non-member as the owner (see "When you'd use it" above — someone with no
login at all). They have no dashboard to open, no way to sign in, and nothing is
emailed about a draft — so a draft saved for them is a booking nobody can pay,
and it is **deleted after 72 hours** with the beds never held. The review screen
says so where you choose. Press **Confirm Booking** for that owner, or save the
draft only if *you* are coming back to confirm it within three days.

**A $0 booking has nothing for the member to pay, so confirm that one
yourself.** With no money owing there is no payment step on their screen — the
booking offers them a **Confirm** button instead, and that button refuses a
member whose subscription is unpaid. Use **Confirm Booking** here rather than
**Save as Draft**, or confirm it from the booking's own page afterwards.

## Settings reference

This is a wizard, not a settings page. The inputs it collects:

| Field | What it controls | Default | Notes / constraints |
| --- | --- | --- | --- |
| Owner type | Existing member vs inline non-member | Existing member | Non-members are billed at non-member rates |
| No email address | Suppress all owner emails (walk-in/phone) | off | Creates a placeholder-email owner; nothing shared with Xero |
| Record a past stay | Create a retroactive booking | off | Up to 365 days back; drafts disabled for these |
| Lodge | Which lodge the booking is at | first/only lodge | Only shown with more than one active lodge |
| Guests | Who is staying | — | Capped at the lodge's resolved capacity, not live availability. Member guests (members outside the owner's family) are added afterwards from the booking's edit panel — see Step 2 |
| Apply credit to this booking | Spend the member's account credit | off | Money in integer cents |
| Notes | Free-text booking notes | empty | Notes ≤ 1000 characters |
| Expected Arrival Time | Roughly when the party expects to reach the lodge — information for the hut leader only | not set | On the hour or half hour. The dropdown offers 6:00 AM–11:00 PM, which covers every ordinary arrival; the system itself accepts any half hour of the day, so a genuine after-midnight arrival can be recorded through the API or simply mentioned to the hut leader. Shown on the kiosk and the lobby wall; changes no date, no charge and no chore assignment. Editable afterwards from the booking page until the check-in date passes; every set and clear is recorded in the audit log |
| Payment method | Card or Internet Banking | Card | Internet Banking option only when the module is on and a balance is due |
| Email choice | Whether the member is emailed | asked at confirm | Recorded in the audit log |

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| The whole page shows a view-only notice | Your admin role can view booking tools but not create bookings | Ask a full admin for bookings edit access |
| Only the lodge kiosk matched the member search | You searched a term that only matches the shared kiosk login | Search by the member's own name or email — the kiosk cannot own bookings |
| "Some nights are over lodge capacity" panel | The booking exceeds available beds | Review the per-night list and press **Confirm over-capacity and create**, or reduce guests/dates |
| "A child is staying with no adult" panel | A child, youth or infant is booked on a night with no adult on the booking who has agreed to come | Check the nights listed. Add an adult or change the stay, or type a reason and press **Record the reason and create** (or **save the draft**). The member can read this reason on their booking |
| "No adult member is staying with these guests" panel | The club's hosting rule applies: non-member guests are staying on a night with no adult member | Type the reason and press **Record the reason and create** (or **Record the reason and save the draft**), or change the guests or dates. The reason and your name are recorded with the booking |
| A panel says "This has changed since you answered" | You had already answered, but the nights, the number over capacity or the club's hosting rule are not what they were | Read the panel again and answer it again. The page keeps an answer only for the booking on it: another member, party, stay or lodge, or going back a step, starts again |
| "The free beds for these dates could not be checked" | The connection dropped, or the site answered with an error, while the dates were being checked, so the page stays on Step 1. Step 2 is not opened, because its warning about beds running short needs that answer | Check your connection, then choose the dates again. If the message keeps coming back, wait a minute and try again, then reload the page |
| "We could not check the free beds for these dates, because too many checks were made in a short time" | More than 60 stay checks came from your internet connection within a minute. Everyone booking from the same office or lodge connection counts towards that. The page stays on Step 1 | Wait a minute, then choose the dates again |
| "Still waiting for an answer about the earlier booking for …" (or draft) at the end of the review | You moved on before the page had an answer to **Confirm Booking** or **Save as Draft**. The buttons stay blocked so that one press is dealt with at a time | Wait. The buttons come back when the answer arrives, or the page opens the earlier booking if it was made |
| "… was saved as a non-member contact" | You pressed **Create new & continue**, then left the form before the answer came. The contact was made, but the page stayed on what you had moved on to | Carry on. To book for them later, start a **Non-member booking**, type their name and press **Use existing** |
| Confirm fails with a XERO_PERIOD_LOCKED error | The Xero accounting period for that date is locked | Choose a date outside the locked period, or unlock the period in Xero |
| "An earlier press on this page already made a booking in …'s name for …" (or saved a draft) | An earlier **Confirm Booking** or **Save as Draft** on this page went through but its reply was lost, and this press was not the same: the member, party, dates, price, options or the choice about emailing the member have changed, or it was the other button | The name is the member the earlier booking is for, who may not be the one picked now. Press **Open that booking** to check it. To make a separate booking, press the button again |
| "An earlier press on this page went through, but what it made in …'s name has since been changed" (or cancelled, or removed) | The booking or draft an earlier press made is no longer as it was left | The name is the member that booking was for, who may not be the one picked now; a deleted draft shows no name. If it was changed it still stands: press **Open that booking** to check it. To make a new one, press the button again |
| "The page has changed since you tried to make a booking for …" (or save a draft for …) | You changed the member, dates, guests or lodge, or went back a step, before the page had an answer to **Confirm Booking** or **Save as Draft**. The message is about that earlier press, and the buttons on the page now send what is on the page now | Read what it says about the earlier booking. If it asks for something, such as a reason or an over-capacity confirmation, or for another press, go through that booking again to answer it. If it says the booking or draft could not be confirmed, check the member's bookings first, because it may have been made. When the page hears that the earlier booking or draft was made, it opens it, and anything not yet saved on the page has to be entered again |
| The page could not confirm whether the booking was created | The reply was lost or the server failed part-way | Check the member's bookings in another tab first. If it is not there, press the same button again on the same page, with the same choice about emailing the member: should the first press have made the booking after all, it opens and no second one is made. That protection needs the site to be open at a secure (https) address. A page you have left or reloaded cannot tell, so check again before pressing there |
| "The price was worked out again for these guests and dates" at the top of the review | The guests, dates or lodge changed after a promo code was applied or credit was ticked, so the discount and credit no longer fitted the booking | Apply the code named in the note again, and tick **Apply credit to this booking** again, if the booking should still have them |
| Cannot Save as Draft | The booking is retroactive or over-capacity | Confirm it instead — drafts are not allowed for those |
| Continue refuses with "has the same name as somebody recorded as this member's own dependant" | A typed guest name exactly matches one of the member's recorded dependants | Answer the question on the guest step — book them as a member, or say it is a different person with the same name |
| The dependant question offers no "book them as a member" button | That dependant is recorded by a parent link but is not in the member's family group, and this screen adds members from the family group | Add them to the family group under **Membership**, then start the booking again |
| The member says the draft you saved has disappeared | Unpaid drafts are removed 72 hours after they are saved | Make the booking again, and either confirm it yourself or ask them to pay within three days |
| A locked-out member cannot complete the free booking you saved for them | A $0 draft has no payment step, and the confirm button refuses an unpaid member | Confirm it for them from the booking page, or use **Confirm Booking** instead of **Save as Draft** |
| You saved a draft for a non-member owner and nothing happened | They have no login, no dashboard and no draft email, so nobody can pay it — and it is deleted after 72 hours | Confirm the booking instead, or open the draft yourself and confirm it within three days |

## Related links

- Back to the [documentation hub](../README.md).
- Sibling guides: [Bookings](bookings.md), [Booking Requests](booking-requests.md),
  [Promo Codes](promo-codes.md), [Bed Allocation](bed-allocation.md),
  [Subscription Lockout](subscription-lockout.md).
- Reference: [`CONFIGURATION.md`](../../CONFIGURATION.md#book-on-behalf) for the
  book-on-behalf rules, the
  [booking/payment flow](../ARCHITECTURE.md#booking-and-payment-flow), and
  [capacity resolution](../CAPACITY_MODEL.md#which-bookings-consume-capacity-the-holding-population).
