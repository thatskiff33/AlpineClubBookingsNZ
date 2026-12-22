- **A bank refund to re-confirm can no longer be put back on the queue over a
  card refund the payment still owes (ALP-1034).** When Xero voids a bank
  refund's credit note, the app puts that refund back on the treasurer's list
  to re-confirm. If an officer dismissed it and later put it back, the app
  checked the payment's free cash without counting a card refund still owed
  on the same payment (one Stripe refused, or one not yet made), so the
  payment could be promised more than it holds. Putting it back now counts
  that card refund, as putting back an edit's refund already does, and is
  refused with the existing "can no longer be put back on the queue" message
  when the money is no longer free. The task stays dismissed. Nothing to do
  after upgrading.
