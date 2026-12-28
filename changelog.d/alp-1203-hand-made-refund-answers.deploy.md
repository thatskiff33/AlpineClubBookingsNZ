## Who

operator

## What to do

Ask the finance officers not to use **Record the Stripe refund** on Stuck States until only the new version is running. An answer can now send the rest of a card refund, and the version before this one does not know about a card refund that was cut that way.

If you have to go back to the version before this one:

1. Ask the finance officers to answer no more of these questions.
2. Open **Admin → Help & system → Stuck States**. Let the app try the refunds under **Waiting to be sent after an answer**, or undo the answers there. That list covers the first try only. An empty list does not mean retries have finished.
3. Before going back, have the database operator run this read-only check. Wait until it returns no rows. If a refund has stopped retrying, have Finance check it in Stripe and settle it on the new version first.

   ```sql
   SELECT id, status FROM "PaymentRecoveryOperation"
   WHERE status IN ('PENDING', 'PROCESSING', 'FAILED')
     AND "allocationPlan" @? '$[*] ? (exists(@.cutFrom) && !exists(@.madeRefundId) && !exists(@.owedAgain))';
   ```

4. On the older version, do not answer or undo **Record the Stripe refund** on any card refund that was answered on this one. Wait until this version is running again.

If you went back with one still waiting, the older version sends the right amount: the rest, once. It does not check first whether Stripe made the whole refund after all, and its emails and booking history can show the whole amount. If the hand-made refund fails later, it can ask to send that part again. If Stripe refused the rest while the older version was running, do not undo that row's answer afterwards, on either version: settle it with **Paid another way** or **Try the card again**. So check what the member has had in Stripe before you pay anything more on that booking.

## How to check it worked

Stuck States opens with no error for an officer with Finance view and Support view. **Record the Stripe refund**, where a row offers it, opens a window titled "What was this Stripe refund for?" that says what the app will send before anything is recorded. You can close it with **Cancel**.
