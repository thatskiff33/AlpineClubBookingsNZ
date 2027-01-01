- **A group joiner's refund appeal is now sized from the payment that paid for
  them (ALP-1433).** When an organiser pays for a group by card, every joiner is
  refunded, the organiser pays again for someone new, and Stripe then fails one of
  the first refunds, that joiner is already owed their money. Before, the app still
  offered an appeal for it, and approving one took the money out of the later
  payment, so the same place could be refunded twice.

  The appeal form, the booking page, the officers' list and the approval now all
  read the joiner's own payment, and show $0.00 while the whole amount is still
  owed. A joiner the later payment paid for is not affected. An appeal approved
  before this release is not changed.

  A change that lowers such a joiner's price follows the same rule. If their own
  payment has nothing left to return, the change is refused instead of taking the
  money from the later payment.

  The officers' email about an unexpected card payment now also says where the
  joiner's card refund stands after the organiser has paid again by bank transfer.
