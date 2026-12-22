- **A booking change taken as account credit no longer blocks another card
  refund still owed (ALP-1056).** When a payment held more than one card
  charge and a card refund was still owed from one of them (an appeal approved
  but not yet paid by Stripe, for example), shortening the booking and taking
  the difference as account credit could record that credit against the same
  charge. The other refund then had no room left on its charge and stayed owed.
  The credit is now recorded against the charges that money is not owed from,
  as a cancellation's already is. An officer completing a booking change
  review as account credit for more than that leaves is now told which card
  refund is still holding the money and to complete the task again once it has
  gone through, instead of "more than was ever captured". Nothing to do after
  upgrading.
