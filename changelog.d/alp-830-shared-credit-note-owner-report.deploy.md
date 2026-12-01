## Who

operator

## What to do

Run the read-only shared-note report once on the live site and give its list to the treasurer:
`pnpm exec tsx --conditions=react-server scripts/xero-shared-note-owner-report.ts`.
It names each payment whose stored refunded total or status changes now that
an edit's Xero credit note two payments reach counts only on the payment of the
booking the edit was raised for. Those totals change on their own at each
payment's next credit-note recount; the report changes nothing. The runbook is
"List the refunded totals the shared-note rule changes (#5466)" in
`docs/MAINTENANCE.md`; any correction sooner than that is the owner's decision.

## How to check it worked

The report ends with "Nothing was changed." and its first line gives how many
payments it checked and how many would change; with none listed, there is
nothing more to do.
