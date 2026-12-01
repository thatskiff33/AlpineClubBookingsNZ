## Who

owner

## What to do

Once only the new version is running, list any refund debt an earlier withdrawal left unbalanced after a member merge (#5438). Run `pnpm run member-money:refund-reservations --dry-run` against the production database and read every `REFUND_PAYABLE_UNBALANCED` row it prints: each names the booking and the refund debt, and the amount the merged-away member and the survivor are out of balance by. Also run `pnpm run booking-ledger:census` and note any `MERGED_DEBTOR_BALANCE` rows for the same bookings.

If the dry run lists any rows and you agree they should be closed on the surviving member, run `pnpm run member-money:refund-reservations --repair-refund-families`. It changes the journal only: it moves the refund-payable balance between the debt's own entries, one booking at a time, and nobody is paid or charged. Running it a second time posts nothing.

Record what you ran and what it printed on issue #5438 (https://github.com/thatskiff33/AlpineClubBookingsNZ/issues/5438).

## How to check it worked

Run `pnpm run member-money:refund-reservations --dry-run` again. It prints no `REFUND_PAYABLE_UNBALANCED` rows, and the repair run's output shows how many closes it posted (`posted`). If the first dry run listed nothing, there is nothing to repair and this step is done.
