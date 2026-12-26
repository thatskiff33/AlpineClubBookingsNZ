## Who

officer

## What to do

Only if someone has voided a failed card refund's reversal invoice in Xero and made another in its place: open **Admin → Finance → Xero Sync → Operations**, find that refund's job (set the status filter to **SUCCEEDED** if the app made the first invoice, **PARTIAL** if the app made it but could not record its payment, or **FAILED** with **All failures** if an officer gave its number) and press **Record its replacement**, then give the new invoice's number. Until now the app refused it. If the button is not there, open **Inbound Events** and replay the notice for the voided invoice first. If no such invoice was ever voided and made again, there is nothing to do.

## How to check it worked

The job no longer offers **Record its replacement**.
