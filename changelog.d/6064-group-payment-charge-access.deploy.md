## Who

operator

## What to do

Before or during the deploy, if the club's Stripe secret key is a restricted key (`rk_…`), confirm in the Stripe dashboard that it has read access to charges, and grant it if not. Without it, an organiser whose card payment succeeded but is not yet recorded in the app is refused when they settle the group again, or when their page checks the payment as they come back from paying: by card with an error, and by bank transfer with no invoice raised. `DEPLOYMENT.md` lists the access under "Stripe restricted key". A standard secret key, or a club without Stripe, needs nothing.

## How to check it worked

The key's permissions in the Stripe dashboard show read access to charges. The exact name of that permission there is unverified until the owner's sandbox capture.
