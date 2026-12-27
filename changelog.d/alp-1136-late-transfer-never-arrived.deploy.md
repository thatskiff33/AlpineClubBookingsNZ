## Who

owner

## What to do

Before or during the deploy, tell every finance officer not to close or put back a late bank transfer refund in **Money to settle** until the old version has fully stopped. This also holds for as long as the old version runs after a rollback. A server on the old version does not know the new choice **The money never arrived**. If it puts back a refund closed that way, the bank transfer stays out of the booking's payments, and closing or paying the refund there can leave the payments wrong or the same money owed twice.

Once the old version has fully stopped, check whether any late bank transfer refund was closed, put back or paid while both versions were running. If none was, go on to the last part. For each one:

1. Open its booking and use **Sync from Xero now**, so the new version reads the invoice again and owes anything the old version left out.
2. If it was put back and shows less than the bank transfer, return the rest by hand and raise its Xero credit note by hand.
3. If it was put back and then closed again as **Raised in error** or as kept by the club, it still reads "The money never arrived" or shows the transfer missing from the booking's payments. Put it back and close it again the same way, so the payments count the transfer. If the app says a newer refund may be for the same money, leave it closed: that refund's receipt already counts the transfer. The exception is a newer refund that was itself closed as **The money never arrived**: the payments then stay short by that transfer, so ask the treasurer to note it. If the closed refund turns out to be real money, and the newer refund is for less than both transfers together, return the difference by hand and raise its Xero credit note by hand.
4. If it was put back and marked paid, the booking's payments stay short by that transfer: ask the treasurer to note it.
5. If another refund on the same booking then refuses **Mark paid** or account credit, follow the message it gives. The app refuses it because the refund in step 3 or 4 may already cover the same money. It also refuses every refund raised on that booking payment afterwards, even one that is plainly owed. Where the message says to ask the treasurer, the treasurer:
   - compares the bank statement with everything already returned: account credit, refunds marked paid and credit given by hand
   - returns only what is still owed by hand, and raises its Xero credit note by hand
   - closes the refused refunds as **Raised in error**, and notes that the booking's payments do not show the money returned by hand.

Then look for a refund that was closed as **Raised in error** before this update because the money never came. If there is none, there is nothing more to do. Closed tasks are listed for 30 days in **Money to settle**, on the admin payments page. For each one:

1. Check the bank statement and the invoice in Xero.
2. If real money has arrived since and nobody has returned it, put the task back and pay it. If the amount is different, leave the task closed, return the money and raise its Xero credit note by hand.
3. If no money ever came, put the task back and close it as **The money never arrived**. Take the mistaken payment out of Xero too, if it is still there.

A task closed more than 30 days ago is no longer listed, so it cannot be put back. Leave it as it is. If money arrives on that invoice later, the app emails everyone who can edit Finance once, and the money is returned by hand.

## How to check it worked

Each task you closed again reads "The money never arrived" in the closed list, and the booking's payments no longer count that transfer.
