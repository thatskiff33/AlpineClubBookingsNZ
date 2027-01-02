- **An old late payment handed back by bank on a deleted booking is counted once in the booking-ledger check (ALP-1426).**
  Where the app had filled in the payment's missing row later, `booking-ledger:census` explained the money twice,
  as a bank hand-back and as a card refund with no record. The booking disagreed, and
  `booking-ledger:back-post` asked for Stripe refund records that could not exist. It now counts the bank
  hand-back alone, and the difference that is left can be signed off in the acknowledgement file. No money moves.
