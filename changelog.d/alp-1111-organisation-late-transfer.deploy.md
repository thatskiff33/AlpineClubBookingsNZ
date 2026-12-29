## Who

owner

## What to do

Once the old version has fully stopped, take a backup, restore it and run the read-only settled-cash report against that copy, not the live database: `docker compose --profile migrate run --rm --no-deps -T -e DATABASE_URL="<restored backup>" migrate pnpm run --silent payments:audit-ib-settled-cash > ~/settled-cash.txt`. It never writes. On a server with only Docker, give the restored copy's address with `-e`, as shown. A `DATABASE_URL=` typed in front of `docker compose` is ignored, and the report then reads the live database. Read only its last section, "Organisations' bank transfers reported as account credit that was never given". Settle each booking there by the steps under "Organisations' transfers once reported as credited (ALP-1111)" in `docs/MAINTENANCE.md`: find how much arrived, then look in **Money to settle** for any task for the booking, whatever it was raised for. If one is open, settle the money through it and do not pay separately; otherwise pay the organisation what is still owed by bank transfer. Then settle its one credit note in Xero. A booking on the list may have been put right already, and never means anyone owes the club money. Keep the list off the public repository and issues.

## How to check it worked

An empty section means there is nothing to do. Otherwise, for each booking listed, the organisation has been paid what it was owed and Xero holds one credit note for that amount with nothing left on it. The booking stays on the report after that, because the report lists what the old version wrote, not what is owed.
