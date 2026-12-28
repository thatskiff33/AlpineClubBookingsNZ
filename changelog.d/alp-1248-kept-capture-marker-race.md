- **A repeat notice of a card payment no longer fails when its officer alert is
  cleared at the same moment (ALP-1248).** Stripe can tell the app about a card
  payment again, for a booking already paid another way. If the payments cron was
  just then clearing that payment's delivered "kept payment" alert, the app could
  fail on the repeat until Stripe sent it once more. No payment was lost. In a
  narrower case the delivered alert was put back on the list to send, so officers
  could be told of the same payment again. The repeat is now handled first time
  and officers are told once. Nothing to do after upgrading.
