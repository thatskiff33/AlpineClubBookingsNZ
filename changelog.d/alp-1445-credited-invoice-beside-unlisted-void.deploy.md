## Who

finance admin

## What to do

Check again any member whose subscription bill was voided but who reads as paid. The
daily refresh looks only at members whose invoices changed, so it does not correct
them by itself.

1. Go to **Admin → Finance → Subscriptions** and find the charges for this season
   that show **VOIDED**. Skip this step if there are none.
2. For each member on one who reads as **Paid**, go to **Admin → Finance → Xero Sync**,
   open **Contact Sync**, and under **Targeted force sync** choose **Membership status**
   and that member.

## How to check it worked

A member who stays **Paid** has an invoice in Xero that was really paid. One whose only
other invoice was credited in full now reads **Not invoiced**, and is offered again in
the billing preview on **Subscriptions**.
