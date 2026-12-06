## Who

operator

## What to do

During the upgrade, until the previous application version has stopped serving requests and running jobs, ask finance officers not to use **The member declined it, so the club keeps it** or **Raised in error** on a bank or cash refund. An older server can put such a refund back on the queue without undoing what the answer recorded. The new version finishes that the next time an officer acts on the refund, but if an older server marks it paid back first, the refund stays recorded as kept and the payment is recorded without a refund to pay.

After the old version has drained, check the audit log on **Finance → Payments** refunds for refunds dismissed with either answer during the upgrade and then put back on the queue. For any of them since marked paid back or given as account credit, ask the treasurer to check the booking's money records and correct them by hand.

## How to check it worked

Confirm only the new version is serving requests and running jobs before officers use the new answers. Then run `pnpm run booking-ledger:census` on the server: it reports no `HAND_BACK_OBLIGATION_DRIFT` or `UNAPPLIED_HAND_BACK` for any refund closed during the upgrade.
