## Who

operator

## What to do

Before the deploy, if the club's Stripe secret key is a restricted key (`rk_…`), confirm in the Stripe dashboard that it has read access to charges, and grant it if not. The app now checks that a group's card payment was not refunded before it marks the group as paid. Without the access, a group card payment is taken but the group stays unpaid, and Stripe keeps sending the event until the access is granted. `DEPLOYMENT.md` lists the access under "Stripe restricted key". A standard secret key, or a club without Stripe, needs nothing.

## How to check it worked

The key's permissions in the Stripe dashboard show read access to charges, and no recent `payment_intent.succeeded` webhook delivery is failing there. The exact name of that permission is unverified until the owner's sandbox capture.
