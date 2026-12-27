## Who

owner

## What to do

Before or during the deploy, tell every finance officer to leave late bank transfer refunds in **Money to settle** alone until the old version has fully stopped: not to mark one paid, give it as account credit, close it or put it back. This also holds for as long as the old version runs after a rollback. A server on the old version does not know the new choice **The money never arrived**. If it puts back a refund closed that way, the bank transfer stays out of the booking's payments, and closing or paying the refund there can leave the payments wrong or the same money owed twice.

Once the old version has fully stopped, check whether any late bank transfer refund was closed, put back, paid or given as credit while both versions were running. If none was, go on to the last part. For each one:

1. Open its booking and use **Sync from Xero now**, so the new version reads the invoice again and owes what the old version left out. If two or more refunds on the booking were closed as **The money never arrived**, or the old version raised two or more refunds after one was, the app can still leave some out and say nothing: ask the treasurer to work out what is still owed (below).
2. If it was put back and shows less than the bank transfer, do not return the difference yet. If the booking has a newer refund, or any of the transfer was returned another way or kept by the club, ask the treasurer to work out what is still owed (below). Otherwise return the rest by hand and raise its Xero credit note by hand.
3. If it was put back and then closed again as **Raised in error** or as kept by the club, it still reads "The money never arrived" or shows the transfer missing from the booking's payments. Put it back and close it again the same way, so the payments count the transfer. If the app says a newer refund may be for the same money, leave it closed: that refund's receipt already counts the transfer. The exception is a newer refund that was itself closed as **The money never arrived**: the payments then stay short by that transfer, so ask the treasurer to note it.
4. If it was put back and marked paid, the booking's payments stay short by that transfer: ask the treasurer to note it.
5. If a refund closed as **The money never arrived** turns out to be real money, but the app will not put it back because a newer refund may be for the same money, ask the treasurer to work out what is still owed. The newer refund may be for less than both transfers. The app also closes such a refund again by itself when an officer works on it.
6. If another refund on the same booking refuses **Mark paid** or account credit, follow the message it gives. The app refuses it because the refund in step 3 or 4 may already cover the same money. It also refuses refunds raised on that booking payment afterwards, even one that is plainly owed. Where the message says to ask the treasurer, the treasurer works out what is still owed, then closes the refused refunds as **Raised in error**.

How the treasurer works out what is still owed on a booking:

1. Add up the bank transfers for the booking on the bank statement.
2. Take off everything already returned: account credit, refunds marked paid, and credit or payments given by hand.
3. Take off what the club keeps: under its cancellation policy, or because the member declined it.
4. Take off any refund still in the queue that the app does not refuse to pay. An officer pays that one as usual, unless step 5 says to wait.
5. If the answer is below zero, too much is queued: no officer pays any refund still in the queue for this booking until the treasurer has checked each one.
6. If the answer is above zero, return it by hand, raise its Xero credit note by hand, and note that the booking's payments do not show it.

Then look for a refund that was closed as **Raised in error** before this update because the money never came. If there is none, there is nothing more to do. Closed tasks are listed for 30 days in **Money to settle**, on the admin payments page. For each one:

1. Check the bank statement and the invoice in Xero.
2. If real money has arrived since and nobody has returned it, put the task back and pay it. If the amount is different, leave the task closed, return the money and raise its Xero credit note by hand.
3. If no money ever came, put the task back and close it as **The money never arrived**. Take the mistaken payment out of Xero too, if it is still there.

A task closed more than 30 days ago is no longer listed, so it cannot be put back. Leave it as it is. If money arrives on that invoice later, the app emails everyone who can edit Finance once, and the money is returned by hand.

## How to check it worked

Each task you closed again reads "The money never arrived" in the closed list, and the booking's payments no longer count that transfer.
