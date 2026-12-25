## Who

owner

## What to do

Once the old version has fully stopped, take a backup, restore it and run the read-only settled-cash report against that copy, not the live database: `DATABASE_URL=<restored backup> pnpm run --silent payments:audit-ib-settled-cash > ~/settled-cash.txt`. It never writes. Look for a cancelled booking whose invoice took more cash than its receipts record: a second bank transfer that the old version did not hand back, before or during the deploy. In the live app, open that booking and use **Sync from Xero now**. If the first transfer was credited or handed back after the cancellation, the app raises one task in **Money to settle** for the extra. If someone already returned that money, dismiss the task as **Already paid another way**; if they added it as account credit by hand, dismiss it as **Raised in error**. If no task appears, compare the invoice and the bank statement with what the club has already returned or rightly kept, and settle any difference by hand. Keep the list off the public repository and issues.

## How to check it worked

Each cancelled booking on that list has a task in **Money to settle** for the extra, or somebody has checked that nothing more is owed on it. An empty list means there is nothing to do.
