## Who

operator

## What to do

Deploy as usual and hold own-money credit until the old version has drained, then have the treasurer map the bank account.

1. Deploy as usual; the migration only adds columns. Do not request any credit of a member's own money until the previous application version and its Xero outbox workers have fully drained: the old version does not know the new receipt operation, and could spend a waiting credit as unbacked.
2. Before anyone requests own-money credit received at the bank, ask the treasurer to set **Member Money Received at Bank** under Xero account mappings to the bank account member receipts arrive in. Until then only the Stripe account can be chosen.
3. Any "Member's own money" request still waiting from before the deploy cannot be approved: reject it, and ask again choosing where the money arrived.
4. Before a rollback: approve or reject every waiting own-money request, and let every queued receipt finish (no `OWN_MONEY_OVERPAYMENT` operation left pending or running in Xero operations), then roll back.

## How to check it worked

Request and approve a small own-money credit on a test member into the mapped bank account. Within a minute Xero operations shows the receipt succeeded, the member's credit shows "Recorded in Xero as an overpayment", and Xero shows one receive overpayment with the reference "App credit" and the credit's id. Match its bank line in Xero; the next Unallocated Payments refresh stops flagging it.
