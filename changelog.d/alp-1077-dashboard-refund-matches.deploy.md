## Who

operator

## What to do

During the deploy, while the old and new versions both run, ask the finance officers not to use **Undo match** on **Admin → Help & system → Stuck States**. The old version does not know a debt that an Undo raised again, so if it closed that row in those minutes it would leave the closing entry unmatched in the member money journal.

If you go back to the old version after an officer has used **Undo match** on a closed card refund, ask the officers not to close the card refund that the Undo raised again until the new version is running, for the same reason.

## How to check it worked

Confirm only the new version is serving requests and running background jobs before telling officers they can use **Undo match** again.

Then look at **Refunds matched automatically** on the same page. A match made while the old version was still running may have sent no email, so read through any made during the switch and tell a finance officer about them.
