## Who

operator

## What to do

After deploying, if the club's Stripe secret key is a restricted key (`rk_…`), grant it read access to balance transactions and payouts, plus read access to the objects they expand (charges, refunds, disputes), in the Stripe dashboard, as `DEPLOYMENT.md` lists under "Stripe restricted key". The exact names of these permissions in the dashboard are unverified until the owner's sandbox capture; if one is still missing, the warning on Background Jobs quotes Stripe's refusal, which names it. A standard secret key, or a club without Stripe, needs nothing. To store Stripe history from before the last 7 days, the owner can then run `pnpm run member-money:stripe-evidence --since <YYYY-MM-DD>` (`docs/MAINTENANCE.md`, "Back-fill Stripe balance evidence").

## How to check it worked

Within 15 minutes, Admin → Help & system → Background Jobs shows "Stripe balance evidence" as current, with no warning. A warning quoting Stripe's refusal names the access still to grant.
