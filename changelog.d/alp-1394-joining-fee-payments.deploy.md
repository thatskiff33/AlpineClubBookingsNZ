## Who

owner

## What to do

Check the joining fees in the money ledger. Wait until the previous version has
stopped and the **Xero inbound reconcile** job has caught up. It reads five joining fee
invoices every six hours, 20 a day, so 40 paid fees take about 48 hours. Then run this under a read-only
database role, with the time the previous version stopped:

`pnpm run member-money:subscription-census --since <that time, such as 2027-01-20T21:00:00+13:00>`

It is the same command as the Ledger M7 check, so one run answers both.

**While both versions run, and after a rollback.** Do not merge members, or delete one,
on the previous version. It does not know a joining fee's new record, and the database
protects it, so two things fail with a database error:

- merging away a member who has a joining fee record;
- deleting a member who was recorded as exempt from the joining fee, although the
  previous version shows them as able to be deleted.

Nothing is changed when either fails. Both work once this version is the one running.

**A payment deleted in Xero while the previous version is still running** can go unseen
at first. The app reads a paid joining fee again once its last read is four weeks old,
and the fee then shows as owed. If Xero does not answer that read, the app asks again
about a day later.

**If you roll back.** Keep the new table. The previous version never reads it, but the two
failures above continue until you upgrade again.

## How to check it worked

The command ends with status 0 and an empty `faults` list. `JOINING_FEE_INVOICE_DRIFT`
names a fee the previous version invoiced at a different amount from the one it
recorded. Each fault is explained in `docs/MAINTENANCE.md`, under **Census the
subscription charges (Ledger M7)**. `JOINING_FEE_WITHOUT_ROW` under `information` is
not a fault.

Look at each `JOINING_FEE_INVOICE_UNNAMED` under `information`: the member may have paid a
fee the ledger still shows as owed. The same page says what to do.
