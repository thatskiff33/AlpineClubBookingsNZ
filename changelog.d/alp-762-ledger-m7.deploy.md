## Who

owner

## What to do

Keep Xero as it is during the upgrade, then check the subscription charges.

1. Do not switch the **Xero integration** module on until the previous version has
   stopped. An old copy of the app does not know that a charge is billed in the app
   only, and could invoice it.
2. Note the time the previous version stopped. Then run this with that time, under a
   read-only database role:

   `pnpm run member-money:subscription-census --since <that time, such as 2027-01-20T21:00:00+13:00>`

**If you roll back.** This is a condition, not a step. If you return to the previous
version after billing in the app only, keep Xero off while it runs, or do not press
**Retry** on those charges.

## How to check it worked

The command ends with status 0 and an empty `faults` list. Each fault is explained
in `docs/MAINTENANCE.md`, under **Census the subscription charges (Ledger M7)**. A
cancellation or payment the previous version handled during the switch can show up
there. Also read `information` for `NOBODY_LEFT_TO_PAY`: those bills are still owed
by people who have left.
