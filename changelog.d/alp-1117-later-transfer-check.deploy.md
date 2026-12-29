## Who

owner

## What to do

Until the old version has fully stopped, do not mark a cancelled booking's hand-back task in **Money to settle** as paid back. This part is for before or during the deploy, and for as long as the old version runs after a rollback, because a server on the old version can close a later-transfer task that the new version raised and then sends Xero the old kind of refund note, which can be too small: $60 in Xero for $180 paid back, although the member still gets the $180.

Once the old version has fully stopped, take a backup, restore it and run the read-only settled-cash report against that copy, not the live database: `docker compose --profile migrate run --rm --no-deps -T -e DATABASE_URL="<restored backup>" migrate pnpm run --silent payments:audit-ib-settled-cash > ~/settled-cash.txt`. It never writes. On a server with only Docker, give the restored copy's address with `-e`, as shown. A `DATABASE_URL=` typed in front of `docker compose` is ignored, and the report then reads the live database. Look for a cancelled booking whose invoice took more cash than its receipts record: a second bank transfer that the old version did not hand back, before or during the deploy. In the live app, open that booking and use **Sync from Xero now**. If the first transfer was credited or handed back after the cancellation, the app raises one task in **Money to settle** for the extra. If someone already returned that money, dismiss the task as **Already paid another way**; if they added it as account credit by hand, dismiss it as **Raised in error**. If no task appears, compare the invoice and the bank statement with what the club has already returned or rightly kept, and settle any difference by hand. Keep the list off the public repository and issues.

## How to check it worked

Each cancelled booking on that list has a task in **Money to settle** for the extra, or somebody has checked that nothing more is owed on it. An empty list means there is nothing to do.
