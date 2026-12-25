## Who

operator

## What to do

During the deploy, while the old and new versions both run, ask the finance officers not to use **Undo match** on **Admin → Help & system → Stuck States**. The old version does not know a debt that an Undo raised again, so if it closed that row in those minutes it would leave the closing entry unmatched in the member money journal.

A page opened before the switch gets an error on **Undo**. Ask officers to refresh Stuck States after the deploy.

If you go back to the old version:

- After an officer has used **Undo match** on a closed card refund, ask the officers not to close the card refund that the Undo raised again until the new version is running, for the same reason.
- The old version again counts a Stripe refund whose match was undone, or that was recorded as paying none of the debts, as paying a card refund it happens to fit. Ask the officers not to use **Nothing left owed** on a card refund of the same amount on that payment until the new version is running: the member may still be owed it.
- Before you go back, list every card refund row, open or closed, whose key an **Undo match** made:

  ```sql
  SELECT "id", "status", "amountCents", "bookingId", "paymentId", "paymentIntentId", "createdAt"
  FROM "PaymentRecoveryOperation"
  WHERE "idempotencyKey" LIKE 'card\_refund\_still\_owed\_answer-%';
  ```

  For each one, open its card payment in Stripe and look for a refund of that amount that the app made and has not recorded. If there is one, get it recorded while the new version is still running. The old version does not know that such a refund paid the row the Undo raised, so it would go on listing that row as owed. After you go back, nobody should pay one of these rows without checking Stripe first.
- The old version drops any email about a match that has not been sent yet, and it is not sent later. Before going back, or as soon as the new version runs again, read through **Refunds matched automatically** and tell a finance officer about the matches made around that time.

## How to check it worked

Confirm only the new version is serving requests and running background jobs before telling officers they can use **Undo match** again.

Then look at **Refunds matched automatically** on the same page. A match made while the old version was still running may have sent no email, so read through any made during the switch and tell a finance officer about them.
