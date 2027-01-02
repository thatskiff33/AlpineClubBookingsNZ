- **Cancelling for account credit now works on a card booking Stripe has no
  record of (#5661).** When a booking was marked paid by card but the app held
  no Stripe payment for it, cancelling it for account credit failed. It now
  completes: the app records the original payment and gives the credit.
  Where the booking is in the money journal, the clearing report lists that
  payment for the treasurer to match by hand.
