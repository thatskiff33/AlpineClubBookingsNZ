# The waitlist & offers

Audience: Member

## What it is

What to do when the nights you want are **full**: join the waitlist, and — if a
bed frees up — accept the offer before it expires. You join the waitlist from the
booking wizard (`/book`) when a night is full, and you act on an offer from **My
Bookings** (`/bookings`) and the emails the club sends. The waitlist states are
in [`STATE_MACHINES.md`](../STATE_MACHINES.md#waitlist-lifecycle).

## When you'd use it

- The nights you want show as **Full** in the booking calendar.
- You are happy to take a different lodge if one has room (where your club runs
  more than one lodge).
- You have received a waitlist **offer** and need to accept it before it lapses.

## Step-by-step

### 1. Join the waitlist

1. In the booking wizard, choose the nights you want. If they are **Full**, the
   wizard offers to add you to the **waitlist** instead of booking.
2. If your club runs more than one lodge, you can **opt into alternate lodges** —
   so an offer can come from another lodge that frees up, not only the one you
   first chose. A lodge is greyed out if your stay is shorter than its minimum
   stay, and the reason is shown under it. Choose more nights to be able to
   tick it.
3. Join the waitlist. Your waitlisted entry appears in **My Bookings** with a
   **Waitlist** status; a later offer shows as **Waitlist Offered**.
4. Open the booking to see your **position**. It is your place in the queue for
   your lodge right now, counting people waiting for nights that overlap yours,
   so someone booking different nights may also be #1. At a club that runs one
   queue across its lodges, someone who joined earlier at another lodge and
   would also take yours counts ahead of you too. It moves up as soon as anyone
   ahead of you leaves the list. It can also move down: someone ahead whose
   offer lapsed, or whose booking the club puts back on the list, takes their
   earlier place again. It is a guide, not a promise: when a bed frees up, it
   goes to the first person whose group fits, so a smaller group behind you can
   be offered a bed your group would not fit.

   If the club deactivates your lodge, you stay on the waitlist without a
   number. You may still get offers at other open lodges you chose, and you can
   accept them. If you chose none or they are all closed, offers pause. They
   also pause if you joined with a promo code or a working-bee discount, because
   a waitlist place with either is only ever offered at your own lodge. When the
   club reactivates your lodge, your original joining time still counts.

   If a lodge's rules stop it offering you a place, your booking says **No offer
   for now at:** with the lodge and the reason: your stay is too short, or your
   party needs a paid-up adult member. You keep your place, and you may still be
   offered any other lodge you chose. To change your dates or
   your party, ask a booking officer. We also email you once for each lodge and
   reason. Cancelling and joining again would lose
   your place.

![The My Bookings list showing a booking with a Waitlist Offered badge alongside a Payment Pending booking](../images/public/member-bookings.png)

### 2. Accept an offer before it expires

1. When a bed frees up, the club offers it to you — you are emailed and the entry
   in **My Bookings** flips to **Waitlist Offered**.
2. Open the offer and **accept it before it expires**. The offer states its
   expiry. If it lapses, the place is offered to the next person on the list,
   so it may go to someone behind you. You keep your place in the queue, and
   you are emailed again if a place opens up for you.
3. If the offer is for a **different lodge** than you first chose (a cross-lodge
   offer), it names the lodge and its **price** — which may differ from your
   original lodge — and asks you to **confirm explicitly**. Accepting books a
   fresh entry at the offered lodge.
4. If your first night has already passed, the offer covers only the **nights
   left**, and so does the price. For example, you asked for 1 to 4 September and
   it is now 2 September: you are offered 2 nights, for the price of 2 nights. A
   guest who was only staying a night that has passed is taken off the booking.
5. If a night passes after the offer was made, pressing **Confirm Booking** books
   nothing yet. The page shows the new dates and price and asks you to confirm
   again. Your offer still ends at the same time.
6. If no adult is staying, your booking waits for the club to approve it after you
   accept. If a night passes while you wait, it comes off the booking and you do
   not pay for it. The other nights stay at the price you accepted, and you never
   pay more than that. If there is nothing to pay at your own lodge, the stay is
   booked at once, but the club must still approve it before you arrive. At
   another lodge, the club must approve it before it is confirmed.
7. Once you accept, settle any payment due exactly as for a normal booking — see
   [Paying for your stay](paying-for-your-stay.md).

## What to expect

| Thing | What to expect |
| --- | --- |
| Joining the waitlist | Only offered when your chosen nights are full |
| Alternate lodges | Opt in to receive offers from other lodges (multi-lodge clubs) |
| Getting an offer | You are emailed and the entry shows **Waitlist Offered** in My Bookings |
| A lodge cannot offer you a place | You are emailed once for each lodge and reason, and your booking shows it while it lasts. You keep your place, and your other lodges can still offer |
| Offer expiry | Each offer expires; if you do not accept in time, the place is offered to the next person and you keep your place in the queue |
| A night has passed | You keep your place, and an offer covers and charges only the nights left. Some clubs pass you over if those are too few for their minimum stay |
| Cross-lodge offer | Names the lodge and its price (which can differ) and needs explicit confirmation |
| After accepting | Pay as normal; a cross-lodge accept creates a fresh booking at that lodge |
| Leaving the waitlist | Open the waitlisted booking (or the one holding an offer) and cancel it — nothing was paid, so there is no refund to work out |

Prices are shown in the club's currency. The cross-lodge alternate-lodge behaviour follows
the club's multi-lodge configuration.

## Troubleshooting

| Symptom | Why it happens | What to do |
| --- | --- | --- |
| Your offer will not accept | It has expired, or capacity changed again before you accepted | If it lapsed, you keep your place in line for the next opening; contact the club office if unsure |
| The offered price is not what you expected | It is a cross-lodge offer at a lodge with different rates | The offer names the lodge and price; confirm only if you are happy with it |
| "This offer has changed" when you confirm | A night of your stay passed since you opened the page | Nothing is booked yet. Check the new dates and price, then confirm again |
| You are not getting offers for other lodges | You did not opt into alternate lodges when you joined, or you joined with a promo code or a working-bee discount | To be considered for other lodges, cancel this waitlist place, then join again without a code or working-bee discount and opt into alternate lodges. You lose your original joining time |
| The offer says a bed is needed but payment is required | Accepting an offer still needs the booking paid | Accept, then pay from the booking's **Complete Payment** card |
| Your booking says **No offer for now at:** a lodge | Your stay is shorter than that lodge's minimum, or your party has no paid-up adult member. The rule may be newer than your place on the list | Ask a booking officer to change your dates or party. You keep your place |
| You no longer want the nights | Plans changed while you were waiting | Open the booking and cancel it — see [Changing or cancelling a booking](changing-or-cancelling-a-booking.md) |

## Related links

- Back to the [Member & Guest Guide](README.md) and the
  [documentation hub](../README.md).
- Sibling guides: [Booking a stay](booking-a-stay.md),
  [Paying for your stay](paying-for-your-stay.md),
  [Changing or cancelling a booking](changing-or-cancelling-a-booking.md).
- Reference: the [waitlist lifecycle](../STATE_MACHINES.md#waitlist-lifecycle).
  Operators run the waitlist queue with the
  [Waitlist](../guides/waitlist.md) guide.
