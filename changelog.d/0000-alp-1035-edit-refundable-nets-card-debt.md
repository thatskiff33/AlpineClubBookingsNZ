- **A booking change no longer offers money a card refund already owes
  (ALP-1035).** When a card refund was still owed on a payment (approved but
  not yet paid by Stripe, or one Stripe refused or failed later), a change
  that lowered the price sized its refund as if that money were still free.
  It could offer, credit or hand back cash that was already going back to the
  card, so more could be returned than was paid, and its own card refund could
  be left without a plan. The quote and the save now leave that money out, the
  same amount whether or not that refund has been paid yet, and the change's
  card refund is planned in full. Nothing to do after upgrading.
