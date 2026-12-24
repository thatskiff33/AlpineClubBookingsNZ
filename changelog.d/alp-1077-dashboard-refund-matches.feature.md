- **Finance officers are told each time the app matches a Stripe dashboard refund by itself, and can undo it (#5535).**
  When someone refunds a card in the Stripe dashboard and it fits exactly one card refund a member is owed, the app
  records that it paid that debt. Until now nobody was told. The officers who receive **Payment failures** alerts now
  get one email for each such match, naming the booking, the member, the amount and the Stripe refund. A match an
  officer records themselves sends none.

  **Stuck States** has a new list, **Refunds matched automatically**, with the matches of the last 90 days. Each has an
  **Undo match** button, for officers with Finance edit, that keeps working after the card refund has closed. The money
  is then owed again, once, under **Card refunds Stripe gave up on**, for you to settle there. Undoing never sends money.
  Where the payment has nothing left to owe from, the row says why it can't be undone.

  Once a match has been undone, or a dashboard refund is recorded as paying none of the debts, **Refunds owed** and
  **Net Collected** no longer count that refund as paying the debt it happens to fit. Those figures can change for a
  booking where that was already recorded. A refund request whose card refund is owed again says so on **Refund
  requests**, and the app does not plan another card refund out of money that debt needs.
