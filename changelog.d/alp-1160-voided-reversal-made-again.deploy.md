## Who

officer

## What to do

Only if someone has voided a failed card refund's reversal invoice in Xero: open **Admin → Finance → Xero Sync → Operations** and find that refund's job with **All statuses** and **All failures** chosen (it can show as succeeded, partial or failed). If the button below is not there, open **Inbound Events** and replay the notice for the voided invoice first.

- If another invoice is live in its place, press **Record its replacement** and give the new invoice's number. Until now the app refused it.
- If none is live, Xero stays over-credited by that refund. Make a new reversal invoice in Xero and record it the same way, or ask the treasurer.
- Check this too if you voided a replacement because an alert told you to: until now the alert for an invoice voided before its Stripe receipt said to void any other made in its place. If you did, none is live.

If no such invoice was ever voided, there is nothing to do.

## How to check it worked

The job no longer offers **Record its replacement**. A succeeded or partial job then shows **Replaced by** and the new invoice's number.
