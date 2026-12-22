- **A booking change no longer sizes its refund on money a card refund already
  owes (ALP-1035).** When a card refund was still owed on a payment (approved
  but not yet paid by Stripe, or one Stripe refused or failed later), a change
  that lowered the price sized its refund as if that money were still free, so
  the amount it offered, credited or handed back could be more than was left
  to return, and its own card refund could be left without a plan. The quote
  and the save now leave that money out of the amount, the same whether or not
  that refund has been paid yet, and the change's card refund is planned in
  full. Which charge a change's account credit is taken off is unchanged and
  tracked separately. Nothing to do after upgrading.
