## Who

owner

## What to do

After the upgrade, on the server, run the read-only stay-range report: first `pnpm run --silent bookings:audit-stay-range-drift --summary`, then the full list to your home directory with `pnpm run --silent bookings:audit-stay-range-drift > ~/stay-range-drift.txt`. It never writes. Keep the full list off the public repository and issues. See "Audit guest stay ranges that disagree with their nights" in `docs/MAINTENANCE.md`.

## How to check it worked

The first line of the output gives the counts and the last line reads "Nothing was changed." Zero drifted means there is nothing to do. If any guest is listed, take the summary to the owner's repair decision; do not edit the rows by hand.
