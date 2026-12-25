## Who

operator

## What to do

Before deploying, if the club's Stripe secret key is a restricted key (`rk_…`), confirm in the Stripe dashboard that it has read access to charges, and grant it if not. Without it, an organiser who settles their group again after their card payment succeeded, but before the app has recorded it, is refused: by card with an error, and by bank transfer with no invoice raised. `DEPLOYMENT.md` lists the access under "Stripe restricted key". A standard secret key, or a club without Stripe, needs nothing.

## How to check it worked

The key's permissions in the Stripe dashboard show read access to charges. The exact name of that permission there is unverified until the owner's sandbox capture.
