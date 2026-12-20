- **Four more automatic card refunds now count as their own, so an appeal raised
  at the same time stays owed.** The edit financial review's refund, the refund
  of a duplicate card capture, the refund after a booking lost its beds while
  payment was going through, and a treasurer-approved late-capture refund now
  record which Stripe refund paid them, as cancellations, booking edits and
  refund appeals already did. Before, if a refund appeal for the same amount on
  the same card payment was approved while one of these refunds was still with
  Stripe, "Refunds owed" could read the appeal as paid, and a further appeal
  could be approved for money the payment no longer held (Stripe refused the
  excess; nothing was paid twice). Nothing to do after upgrading.
