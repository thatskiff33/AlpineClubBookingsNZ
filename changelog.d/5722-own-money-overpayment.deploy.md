## Who

operator

## What to do

Before or during the deploy, hold own-money credit until the old version has drained, then have the treasurer map the bank account.

1. This step's own migration only adds columns and needs no outage. The release it ships in does need a maintenance window, for `20270110010000_member_money_lines_differ`: follow that step. Do not request any credit of a member's own money until the previous application version and its Xero outbox workers have fully drained: the old version does not know the new receipt operation, and could spend a waiting credit as unbacked.
2. Before anyone requests own-money credit received at the bank, ask the treasurer to set **Member Money Received at Bank** under Xero account mappings to the bank account member receipts arrive in. Stripe receipts likewise require an explicitly configured Stripe Bank Account.
3. Any "Member's own money" request still waiting from before the deploy cannot be approved: reject it, and ask again choosing where the money arrived.
4. Before rollback, stop new receipt requests, approve or reject all pending ones, and drain receipt workers. Check the lots, not just the queue: FAILED and PARTIAL operations can also leave spendable credit without a linked receipt. **Do not roll back unless this query returns zero.** Otherwise the old worker could mint a second document when the credit is spent.

```sql
SELECT count(*) AS unlinked_receipt_lots
FROM "MemberCredit" AS lot
JOIN "AdminCreditAdjustmentRequest" AS request ON request.id = lot."approvalRequestId"
WHERE request."ownMoneyReceiptAccount" IS NOT NULL AND lot."xeroCashCreditId" IS NULL;
```

## How to check it worked

Request and approve a small own-money credit on a test member into the mapped bank account. Within a minute Xero operations shows the receipt succeeded, the member's credit shows "Recorded in Xero as an overpayment", and Xero shows one receive overpayment with the reference "App credit" and the credit's id. Match its bank line in Xero; the next Unallocated Payments refresh stops flagging it.
