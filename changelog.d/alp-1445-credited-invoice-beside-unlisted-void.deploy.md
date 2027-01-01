## Who

officer

## What to do

Check again any member whose subscription bill was voided but who reads as paid. The
daily refresh looks only at members whose invoices changed, so it does not correct
them by itself.

1. Go to **Admin → Finance → Subscriptions** and, under **Durable charge queue**, find
   the charges for this season that show **VOIDED**. That list holds only the newest 100
   charges. If it shows fewer than 100 and none is **VOIDED**, there is nothing to do.
   If it shows 100, older ones are missing from it, so look in Xero as well: search the
   sales invoices for `MEMSUB-`, which starts the reference of every subscription
   invoice the app raises, and note who each voided one for this season was billed to.
   For a family's bill, note everyone in the family.
2. For each member on one who reads as **Paid**, go to **Admin → Finance → Xero Sync**,
   open **Contact Sync**, and under **Targeted force sync** choose **Membership status**
   and that member. Then press **Run Force Sync**.

## How to check it worked

A member who stays **Paid** has an invoice in Xero that was really paid. One whose only
other invoice was credited in full now reads **Not Invoiced**, and is offered again in
the billing preview on **Subscriptions**.

Before you bill a member who now reads **Not Invoiced**, look at their invoices in Xero.
If they paid one raised by hand that carries only the fee's own code, not your usual
subscription account, the app may not have counted it. Do not bill them again: use
**Mark as paid (manual)** on **Subscriptions**.
