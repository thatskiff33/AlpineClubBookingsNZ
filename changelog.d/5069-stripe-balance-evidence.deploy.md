## Who

operator

## What to do

After deploying, if the club's Stripe secret key is a restricted key (`rk_…`), grant it Read access to Balance transactions and Payouts in the Stripe dashboard, as `DEPLOYMENT.md` lists under "Stripe restricted key". A standard secret key, or a club without Stripe, needs nothing. To store Stripe history from before the last 7 days, the owner can then run `pnpm run member-money:stripe-evidence --since <YYYY-MM-DD>` (`docs/MAINTENANCE.md`, "Back-fill Stripe balance evidence").

## How to check it worked

Within 15 minutes, Admin → Background Jobs shows "Stripe balance evidence" as current, with no warning about reading balance transactions or payouts.
