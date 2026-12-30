## Who

operator

## What to do

Run `pnpm run booking-ledger:census` against the production database under a SELECT-only role, once the new version is serving and the previous one has drained. It is read-only. `docs/MAINTENANCE.md`, under "The member-credit sections", explains its two member-credit sections.

## How to check it worked

The section "Member credit, rows against the journal" ends its heading with "0 difference(s)". Rows listed as waiting for M9 are expected when the newest was written before this release. Send to the developer any difference it lists, and any waiting row written since the release, and change neither record.
