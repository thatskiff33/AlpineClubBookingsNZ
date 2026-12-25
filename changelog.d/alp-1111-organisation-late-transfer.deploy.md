## Who

owner

## What to do

After the upgrade, run the read-only settled-cash report against a restored backup, not the live database: `DATABASE_URL=<restored backup> pnpm run --silent payments:audit-ib-settled-cash > ~/settled-cash.txt`. It never writes. Read only its last section, "Organisations' bank transfers reported as account credit that was never given". For each booking there: (1) find in Xero and on the bank statement how much arrived for it, and whether the club has already paid any of it back; (2) if money is still owed, pay it to the organisation by bank transfer - the app raises no task for these and shows nothing left to refund, so this is done outside it; (3) record that bank payment in Xero as a refund of the account-credit note the report names, so Xero holds one note for the cash. If the note is still queued, wait until it is in Xero; if none was queued, raise one by hand. A booking on the list may have been put right already, and never means anyone owes the club money. Keep the list off the public repository and issues. See "Organisations' transfers once reported as credited (ALP-1111)" in `docs/MAINTENANCE.md`.

## How to check it worked

An empty section means there is nothing to do. Otherwise, for each booking listed, Xero shows its account-credit note fully used by the bank payment to the organisation. The booking stays on the report after that, because the report lists what the old version wrote, not what is owed. A backup taken later should list no new bookings.
