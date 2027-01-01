## Who

owner

## What to do

Check the joining fees in the money ledger. Wait until the previous version has
stopped and the **Xero inbound reconcile** job has run for about six hours, so fees
charged by the previous version have been picked up. Then run this under a read-only
database role, with the time the previous version stopped:

`pnpm run member-money:subscription-census --since <that time, such as 2027-01-20T21:00:00+13:00>`

It is the same command as the Ledger M7 check, so one run answers both.

**If you roll back.** Keep the new table. The previous version ignores it.

## How to check it worked

The command ends with status 0 and an empty `faults` list. `JOINING_FEE_INVOICE_DRIFT`
names a fee the previous version invoiced at a different amount from the one it
recorded. Each fault is explained in `docs/MAINTENANCE.md`, under **Census the
subscription charges (Ledger M7)**. `JOINING_FEE_WITHOUT_ROW` under `information` is
not a fault.
