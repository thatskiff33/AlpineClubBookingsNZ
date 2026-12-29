## Who

operator

## What to do

Before or during the deploy, and until the old version has fully stopped, ask the finance officers not to use **Undo match** on **Admin → Help & system → Stuck States**. The old version does not know a debt that an Undo raised again, so if it closed that row in those minutes it would leave the closing entry unmatched in the member money journal.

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

  For each one, open its card payment in Stripe and look for a refund of that amount that the app made and has not recorded. The old version does not know that such a refund paid the row the Undo raised, so it would go on listing that row as owed. If there is one, get it recorded while the new version is still running:

  1. In Stripe, find that card payment's `charge.refunded` events and open one whose delivery to this site failed.
  2. Choose **Resend**. The app then records every refund on that card payment, whichever of its refunds the event was for. Stripe offers **Resend** in the Dashboard for 15 days after the event. For 30 days its CLI can do it: `stripe events resend <event_id> --webhook-endpoint=<endpoint_id>`, with the id of this site's own endpoint. Without `--webhook-endpoint` the event goes only to the CLI's local listener, not to the site.
  3. Check **Card refunds Stripe gave up on**. If the Undo's row was open, it should now read **nothing left owed**. If it still shows money owed, do not pay it: the app may have counted that refund on another card refund. If the row was already closed by bank transfer, it is now listed under **Card refunds paid back twice**.

  Resending an event the app has already handled does nothing: it answers that it has seen it. If no undelivered event is left to resend, the app has no button that records the refund. Write down the row's id and the refund's id, and tell the finance officers not to pay that row.

- After you go back, nobody should pay one of these rows without checking Stripe first. If the row does not offer **Paid another way**, do not pay it: the old version may be refunding the card.
- If a row like these was partly paid another way, the rest is on a separate row whose key starts `card_refund_still_owed_` with no `answer-` after it, so the query above misses it. Recording a refund does not reduce it either. Before anyone pays the rest of a part-paid row, on either version, check Stripe for a refund that already covered it.
- The old version drops any email about a match that has not been sent yet, and it is not sent later. Before going back, or as soon as the new version runs again, read through **Refunds matched automatically** and tell a finance officer about the matches made around that time.

## How to check it worked

Confirm only the new version is serving requests and running background jobs before telling officers they can use **Undo match** again.

Then look at **Refunds matched automatically** on the same page. A match made while the old version was still running may have sent no email, so read through any made during the switch and tell a finance officer about them.
