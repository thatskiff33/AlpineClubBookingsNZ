## Who

operator

## What to do

During the upgrade, until the previous application version has stopped serving requests and running jobs, ask finance officers not to use **The member declined it, so the club keeps it** (**The member declined it** on an approved appeal's refund) or **Raised in error** on a bank or cash refund. An older server can put such a refund back on the queue without undoing what the answer recorded. The new version finishes that the next time an officer acts on the refund, but if an older server marks it paid back first, a refund the club kept stays recorded as kept and its payment is recorded without a refund to pay. An approved appeal's payment is recorded correctly, but its task keeps the old answer.

After the old version has drained, run `pnpm run booking-ledger:census` on the server. It only reads, and it is the dependable check: it compares what each refund still owes with what the money records hold, whoever acted on it.

To see which refunds were involved, open **Admin → Help & system → Audit Log** (`/admin/system/audit-log`), set the date range to the upgrade window and put `booking-payment.manual-refund-task.reopen` in **Search**. Each entry is a refund put back on the queue; its row names the refund and the booking. For any refund dismissed with either answer during the upgrade, put back, and since marked paid back or given as account credit, ask the treasurer to check the booking's money records and correct them by hand.

## How to check it worked

The census reports no `HAND_BACK_OBLIGATION_DRIFT` and no `UNAPPLIED_HAND_BACK` for a refund closed during the upgrade. Confirm too that only the new version is serving requests and running jobs before officers use the new answers.
