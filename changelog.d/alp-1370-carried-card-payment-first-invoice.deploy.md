## Who

operator, then the treasurer

## What to do

Once the new version is serving and the previous one has drained, run the booking-vs-Xero repair as a dry run (`docs/MAINTENANCE.md`, "Card payment not recorded in Xero"). Look for `ADDITIONAL_CAPTURE_NOT_RECORDED_IN_XERO` findings with an amount already recorded: each is a card payment that also covered money still owing on the booking's first invoice. The treasurer checks that invoice in Xero, then the operator applies the finding's action by its key if the money is missing there.

## How to check it worked

Run the dry run again. Each finding you applied is gone, and Xero shows the payment on the booking's first invoice once. Any the app refused is listed with its reason, and an officer has been emailed.
