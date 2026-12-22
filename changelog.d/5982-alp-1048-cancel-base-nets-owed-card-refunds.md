- **A cancellation no longer refunds money another card refund already owes
  (ALP-1048).** When a card refund was still owed on a payment (a duplicate
  charge's, a booking change's or an appeal's, approved but not yet paid by
  Stripe, or one Stripe refused or failed later), cancelling the booking sized
  its refund as if that money were still free. The member could be told a
  refund the payment could not carry, and an officer was left a part to check
  that could only be dismissed once the other refund went through. The cancel
  and its dialog now leave that money out of the refund, the same figure in
  both, and the cancellation's card refund is planned in full. A refund taken
  as account credit is recorded against the charges that money is not owed
  from. Nothing to do after upgrading.
