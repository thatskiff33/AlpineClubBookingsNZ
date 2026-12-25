- **Finance officers are told each time the app matches a Stripe dashboard refund by itself, and can undo it (#5535).**
  When someone refunds a card in the Stripe dashboard and it fits exactly one card refund a member is owed, the app
  records that it paid that debt. Until now nobody was told. The officers who receive **Payment failures** alerts now
  get one email for each such match, naming the booking, the member, the amount and the Stripe refund. A match an
  officer records themselves sends none.

  **Stuck States** has a new list, **Refunds matched automatically**, with the matches of the last 90 days. Most have
  an **Undo match** button, for officers with Finance edit, that keeps working after the card refund has closed. The
  money is usually owed again, once, and counts in **Refunds owed**. The dialog says when it is not. If the card
  refund had closed, it is listed under **Card refunds Stripe gave up on** for you to settle there. If it was still
  open, it stays open, and the app sends nothing for it for now. Once it is listed under **Card refunds Stripe gave up
  on**, open **Record the Stripe refund** on its row. If no Stripe refund paid the debt, choose **This refund paid
  none of these debts**. Then use **Try the card again** or **Paid another way**. Undoing never sends money. Where the
  booking has another card refund of the same amount, the app warns first: undoing could have the member paid twice.

  Where a card refund is still open and the payment holds nothing more for it, the match can't be undone, because the
  debt would then be on no list. **This refund paid none of these debts** is refused for the same reason. Nor can a match
  be undone, open or closed, where that would make another card refund of the same amount read as owed when it has been
  paid. Where the card refund has closed, the row says why the match can't be undone if the
  payment no longer holds enough to owe it again, another refund paid it as well, or a refund that Stripe failed later
  is on the payment. An undone match can't be put back on the list, but an officer can still record that the refund
  paid the debt after all. Once a match is more than 90 days old, it can't be undone if its card refund has closed.

  Once a match has been undone, or a dashboard refund is recorded as paying none of the debts, **Refunds owed** and
  **Net Collected** no longer count that refund as paying the debt it happens to fit. Those figures can change for a
  booking where that was already recorded. A refund request whose card refund is owed again says so on **Refund
  requests**, and the app does not plan another card refund out of money that debt needs.
