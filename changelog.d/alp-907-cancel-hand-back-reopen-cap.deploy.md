## Who

owner

## What to do

Run this read-only query once against the live database after this release. It
writes nothing. It lists each payment whose open bank-transfer refund tasks add
up to more than the payment still holds, which is the state a reopened
cancellation task could leave before this release:

```sql
SELECT p.id AS payment_id, p."bookingId" AS booking_id, p."amountCents" - p."refundedAmountCents" AS cash_left_cents,
       SUM(t."amountCents") AS open_hand_back_cents, COUNT(*) AS open_tasks
FROM "Payment" p
JOIN "ManualRefundTask" t ON t."paymentId" = p.id
WHERE t.status = 'OPEN' AND t.kind = 'CANCELLED_BOOKING_HAND_BACK'
  AND COALESCE(t."occurrenceKey", '') NOT LIKE 'group-organiser-hand-back:%'
  AND p.status IN ('SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED')
GROUP BY p.id
HAVING SUM(t."amountCents") > p."amountCents" - p."refundedAmountCents"
ORDER BY p."bookingId";
```

Review any rows with the treasurer: on each booking, decide which refund task
stands and dismiss the other with its reason through the payments board. Change
nothing in the database directly.

## How to check it worked

The query returns no rows, or every row it returned has been settled through
the payments board and the query, run again, returns none.
