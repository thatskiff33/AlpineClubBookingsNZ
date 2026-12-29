## Who

owner

## What to do

Once only the new version is running, list any refund debt an earlier withdrawal left unbalanced after a member merge (#5438). Run `pnpm run member-money:refund-reservations --dry-run` against the production database and read every `REFUND_PAYABLE_UNBALANCED` row it prints: each names the booking and the refund debt, the amount it is out of balance by, each member's balance on it (`nets`: member ids and cents, no names), and `repairable`, whether the repair will close it. Also run `pnpm run booking-ledger:census` and note any `MERGED_DEBTOR_BALANCE` rows for the same bookings.

If the dry run lists any repairable rows and you agree they should be closed on the surviving member, run `pnpm run member-money:refund-reservations --repair-refund-families`. It changes the journal only: it moves the refund-payable balance between the debt's own entries, one booking at a time, and nobody is paid or charged. It prints each booking's closes (`closed`, each also recorded in the audit log), any booking it could not repair (`refused`, with the reason; it carries on with the rest and exits 1), and, if something else went wrong, the booking it stopped at (`failed`; everything before it is already saved and printed, and it exits 1). Record the output either way. Running it a second time posts nothing.

Keep what you ran and what it printed with the club's own private records. It names bookings and members' balances, so keep it off the public repository and its issues.

## How to check it worked

Run `pnpm run member-money:refund-reservations --dry-run` again. It prints no `REFUND_PAYABLE_UNBALANCED` row with `repairable: true`, and the repair run's output shows how many closes it posted (`posted`), an empty `refused` and `failed: null`. If `failed` is set, a fault stopped the run part-way: run the dry run again, and if repairable rows remain run the repair once more (it skips anything already closed). If it fails again at the same booking, stop and ask for help. Any `REFUND_PAYABLE_UNBALANCED` row still listed (with `repairable: false`), or any refused booking, is not something a re-run fixes: ask for help instead of running the repair again. If you ask in public, give only the number of rows and the reason printed, never a booking, a member id or an amount. If the first dry run listed nothing, there is nothing to repair and this step is done.
