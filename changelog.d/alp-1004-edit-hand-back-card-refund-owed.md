- **An edit's refund hand-back can no longer be put back on the queue over a
  card refund the payment still owes.** After a refund appeal's card refund is
  approved, the money is owed until Stripe makes it, and stays owed if Stripe
  refuses it. Reopening a dismissed edit refund hand-back used to read that
  money as free, so a $400 payment could be promised $500 back. The reopen is
  now refused with the existing "can no longer be put back on the queue"
  message, and the task stays dismissed. An edit review refunded by hand is
  capped the same way: the most it accepts drops by the card refund still
  owed. When a card refund is still owed the officer sees "Part of this
  payment is still owed as a card refund. Check the booking's payments or
  confirm a smaller amount." When refunds already promised back by hand lower
  the limit too, the message names both and asks the officer to settle or dismiss
  those refund tasks, or confirm a smaller amount. Nothing to do after
  upgrading.
