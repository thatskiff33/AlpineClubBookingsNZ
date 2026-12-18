## Who

owner

## What to do

Run this read-only query once against the live database after this release,
once the old colour has stopped serving: during the blue-green overlap the old
code can still reopen a cancellation task for its full amount. It writes
nothing. It lists each payment whose open bank-transfer refund tasks add
up to more than the payment still holds, which is the state a reopened
cancellation task could leave before this release. From this release a
reopened cancellation task comes back only for the money still free, so no new
row should appear:

```sql
SELECT p.id AS payment_id, p."bookingId" AS booking_id, p."amountCents" - p."refundedAmountCents" AS cash_left_cents,
       SUM(t."amountCents") AS open_hand_back_cents, COUNT(*) AS open_tasks
FROM "Payment" p
JOIN "ManualRefundTask" t ON t."paymentId" = p.id
WHERE t.status = 'OPEN' AND (t.kind = 'CANCELLED_BOOKING_HAND_BACK' OR t.kind IS NULL)
  AND p.status IN ('SUCCEEDED', 'PARTIALLY_REFUNDED', 'REFUNDED')
GROUP BY p.id
HAVING SUM(t."amountCents") > p."amountCents" - p."refundedAmountCents"
ORDER BY p."bookingId";
```

It compares the open tasks with the payment's amount less what it has
refunded. It does not also count late bank-transfer cash credited to the member,
card refunds still owed or a superseded card capture held back, as the app's
cap does, so it can miss a payment where those make up the difference. If you
know of a booking whose refund appeal was approved after its cancellation task
was dismissed, check that booking's page as well.

Settle any listed booking with the treasurer: on each, decide which refund task
stands and dismiss the other with its reason through the payments board. A
dismissed cancellation task put back afterwards comes back only for the money
still free. Change nothing in the database directly.

## How to check it worked

The query returns no rows, or every row it returned has been settled through
the payments board and the query, run again, returns none.
