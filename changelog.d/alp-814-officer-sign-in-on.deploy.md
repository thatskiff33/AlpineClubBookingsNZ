## Who

operator

## What to do

Before or during the deploy, tell every Full Admin and every officer whose role can edit Finance or Support & System that from this release they must set up an authenticator app or a passkey, and that they have a grace period (14 days unless the club changed it under Admin, Login & Security) before the admin pages are held back until they do.

A factor reset stored 12 to 13 hours ahead, from the hours before the deploy or from the old colour while it drains, does not cut that grace period short.

Officers who already have an app or a passkey will be asked for it on their next request after the deploy, and at every sign-in from then on. An AI app they connected before the deploy stops working until they connect it again. Destructive admin actions will ask "Confirm it's you" when their last sign-in or confirmation is more than five minutes old.

Before the deploy, also make sure whoever runs the server knows the break-glass command for a club whose only Full Admin loses their factor:

```bash
pnpm run auth:reset-factors -- --member <email>
```

If the switch-on has to be undone, set `OFFICER_SIGN_IN_ENFORCED` to `false` in `src/lib/officer-sign-in-switch.ts` and deploy again; no data needs changing.

## How to check it worked

A Full Admin opening Admin, Login & Security sees the Officer two-factor card, and its list of officers who have not set up an app or a passkey shows only the people you expect.
