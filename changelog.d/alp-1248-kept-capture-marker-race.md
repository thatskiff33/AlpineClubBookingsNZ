- **A card payment is no longer refused by the app when an officer alert is
  cleared at the same moment (ALP-1248).** When Stripe sent a card payment again
  for a booking already paid another way, and the payments cron was just then
  clearing that payment's delivered "kept payment" alert, saving the payment
  could fail until Stripe sent it once more. In a narrower case the delivered
  alert was put back on the list to send, so officers could be told of the same
  payment again. The payment is now saved and officers are told once. Nothing to
  do after upgrading.
