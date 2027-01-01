- **A joiner's refund that Stripe fails later can now be settled after the group
  organiser has paid again (ALP-1424).** When an organiser pays for a group by
  card, every joiner is refunded, and the organiser then pays again for someone
  new, Stripe can still fail a refund out of the first payment. Before, the app
  refused to send that refund again and Stuck States refused "Paid another way",
  so the treasurer had no way to finish it.

  Both now work. The refund always comes out of the payment the joiner was paid
  for with, never the later one, and a payment of another group is still
  refused. Before it sends one of these refunds, the app also checks that
  everything refunded, still owed or already paid back by bank out of that
  payment is no more than the payment took. If it is more, no money is sent and
  the refund stays owed on Stuck States.
