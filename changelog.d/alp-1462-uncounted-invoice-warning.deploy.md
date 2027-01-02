## Who

officer

## What to do

Once, before the next subscription billing run:

1. Go to **Admin → Finance → Subscriptions** and choose the season you are billing.
2. If your club sets age groups by **Their age today**, write down the preview's amounts
   first. The repair can lower the bill of a member with no Joined Date and no
   membership type set for the season.
3. Press **Repair Stale Linked Members** and wait for it to finish. It checks each
   linked member who reads as **Not Invoiced**, about one a second, so a large club
   takes some minutes.
4. Press **Refresh preview**. If you wrote the amounts down, compare them, and check any
   that went down before you confirm.
5. If the page reported an error, or the preview still counts members not checked, run
   it again the next day: Xero limits how much the app can ask in a day.

## How to check it worked

The preview no longer says that members billed here have not been checked for other
invoices in Xero.

Then, before you confirm:

- Look at the invoices of any member the preview names as one who **could not be
  checked**. The repair cannot clear them. One with no row for the season is not in the
  list on the page, so there is no **Mark as paid (manual)** for them. If one
  of their invoices is their subscription, do not bill them again: see "Members the app
  could not check" in `docs/guides/subscriptions.md`.
- Any member named under **Check before confirming** has another invoice in Xero. Look
  at it, and use **Mark as paid (manual)** if it was their subscription.
- Where a family's bill goes to a payer it does not cover, look at the payer's own
  invoices in Xero. The app does not check those.
