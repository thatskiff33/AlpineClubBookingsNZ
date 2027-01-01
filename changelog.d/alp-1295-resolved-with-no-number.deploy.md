## Who

officer

## What to do

While both versions run, do not retry an invoice you marked non-replayable. If you gave its number and it was then voided or deleted in Xero before the app linked it, an old worker can forget the number without putting the mark back. **Retry** or **Retry Active Failed** could then send a new invoice. Check Xero, mark the operation non-replayable again if needed, and wait for the old workers to stop before using **Resolve**.

For the same reason, do not retry a booking invoice Xero never answered for while both versions run. An old worker can replace the only record of what was first sent.

Look for booking invoices that were resolved before this release with only a reason. The app does not know which Xero invoice belongs to those bookings, so it cannot match the member's payment, and it cannot be told the number now.

1. Open **Admin → Xero operations**. Choose **Failed** as the status, then **All failures** under Failure.
2. Look at each invoice operation that shows as resolved and is for a booking's own invoice. Open its booking.
3. If the booking is already paid, or no invoice was needed, there is nothing to do.
4. If the booking is unpaid, find its invoice in Xero. Once the member has paid that invoice, open the booking and use **Record manual payment** under **Cash / off-Xero payment**. Do this before any bank transfer hold runs out, because a booking the hold has cancelled cannot be marked paid.
5. If the invoice is not paid yet, note the booking and look at the invoice again before the hold's deadline.

Do not force sync such a booking. That sends a second invoice.

If a booking was already cancelled by its hold although the member had paid, nothing here puts it back. Make the booking again if the beds are free, or return the money.

For a booking change's extra invoice resolved the same way, look in Xero yourself for its payment.

## How to check it worked

Every unpaid booking whose own invoice was resolved with only a reason either has its payment recorded, or is on your list to look at again before its hold runs out.
