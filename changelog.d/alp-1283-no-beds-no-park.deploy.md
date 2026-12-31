## Who

officer

## What to do

On **Booking requests**, open the **Approvals** tab and choose **Pending**. Look
for cards whose **Status** is `AWAITING_REVIEW`. An earlier version could give one
of these beds the lodge did not have, and this release does not take them back.

For each one, check whether the lodge is over its bed limit on those nights,
starting with the nearest check-in. If it is, decide the booking before you take
any other for those nights. Rejecting it cancels it and frees its beds. Approving
one with something to pay leaves it unpaid and without beds, so the member can pay
only if there is room. Approving one with nothing left to pay books it there and
then, and is refused, with nothing changed, if a night still to come has no bed. A
booking from a booking request, or with a payment record, is not booked this way.

## How to check it worked

No `AWAITING_REVIEW` card on the **Pending** list is for a night that has more
people than beds.
