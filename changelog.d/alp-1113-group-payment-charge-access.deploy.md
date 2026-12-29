## Who

operator

## What to do

Before or during the deploy, and before the new version takes a payment, if the club's Stripe secret key is a restricted key (`rk_…`), do this step. Confirm the key can create refunds. In Stripe's permission reference that access includes reading charges. The app now checks that a group's card payment was not refunded before it marks the group as paid. A standard secret key, or a club without Stripe, needs nothing.

Without the access, a group card payment is taken but the group stays unpaid, and the app emails the admins once for that payment. In live mode Stripe tries again for up to three days. After that, someone must press Resend on the event in the Stripe dashboard, which works for up to 15 days after the event. Until the payment is recorded the group reads as unpaid. After about 48 hours, or sooner near check-in, the clean-up may release its beds and email the organiser that no completed payment is recorded, although one was taken. If the beds have been released, the resent event refunds the payment and the organiser must pay again.

## How to check it worked

The key's permissions in the Stripe dashboard show it can create refunds, and no recent `payment_intent.succeeded` webhook delivery is failing there. The exact name of that permission is unverified until the owner's sandbox capture.
