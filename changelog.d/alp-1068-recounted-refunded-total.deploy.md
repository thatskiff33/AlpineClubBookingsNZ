## Who

owner

## What to do

After the upgrade, run the read-only refunded-total report against a restored backup, not the live database: `DATABASE_URL=<restored backup> pnpm run --silent payments:audit-refunded-total > ~/refunded-total.txt`. It never writes. Look for payments whose line shows `invoice corrections` above $0.00. For a booking that is not cancelled, replay the correction's credit note event on the live site (Xero, Inbound events, Replay). For a cancelled booking, check whether the member was credited too much, and decide what to do; the app takes nothing back. Keep the list off the public repository and issues. See "Audit refunded totals left short by the old refund arithmetic (#3640)" in `docs/MAINTENANCE.md`.

## How to check it worked

After any replay, run the report again on a newer backup. No booking that is still live should be listed with an invoice correction above $0.00. If none was listed the first time, there is nothing to do.
