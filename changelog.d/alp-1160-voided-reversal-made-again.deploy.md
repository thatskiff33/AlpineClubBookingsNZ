## Who

officer

## What to do

Only if someone has voided a failed card refund's reversal invoice in Xero: open **Admin → Finance → Xero Sync → Operations** and find that refund's job with **All statuses** and **All failures** chosen (it can show as succeeded, partial or failed). If the button below is not there, open **Inbound Events** and replay the notice for the voided invoice first.

- If another invoice is live in its place, press **Record its replacement** and give the new invoice's number. Until now the app refused it. If the failed refund's own credit note was voided too, void that invoice in Xero instead.
- If none is live, look at the failed refund's own credit note in Xero. If that note is still live, Xero stays over-credited by that refund: make a new reversal invoice and record it the same way, or ask the treasurer. If that note was voided too, make no invoice: there is nothing to put back, and the job keeps the button.
- Check this too if you voided a replacement because an alert told you to: until now the alert for an invoice voided before its Stripe receipt said to void any other made in its place. If you did, none is live.

If no such invoice was ever voided, there is nothing to do.

## How to check it worked

Once a replacement is recorded, the job no longer offers **Record its replacement**. A succeeded or partial job then shows **Replaced by** and the new invoice's number.
