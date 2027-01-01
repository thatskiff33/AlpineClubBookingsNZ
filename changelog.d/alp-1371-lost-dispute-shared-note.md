- **A lost card dispute now counts in full when two bookings share a Xero credit note (ALP-1371).**
  A booking paid $400 by card and was cut to $350, and its $50 credit note paid part of another
  booking's $400 invoice, so $750 came in. If the bank then took back all $400 of the card payment,
  cancelling the other booking still gave back $400: $800 in all. It now gives back $350. A loss comes
  off the first booking's own price first, so a loss of up to $350 leaves the other booking its full
  $400, and it does not matter which booking is cancelled first, bar the last case below. The app
  corrects the other booking when Stripe reports the dispute lost, and again if Stripe later reports it
  won. Money already taken off a refund owed by hand is not counted twice, nor is a loss on a card
  charge that still owes a refund. Disputes recorded before this version are corrected when the first
  booking's refunds next change or Xero next syncs the note. Four cases are left. If the other booking
  was already cancelled when more than $350 is lost, its $400 cannot be taken back. If $50 had already
  been paid back by hand on the first booking and the bank then takes all $400, $800 goes out. If the
  first booking is never cancelled, a small loss is between the club and that booking's member. If the
  first booking was paid partly with account credit, lost its whole card payment and was cancelled at
  less than a full refund, the other booking can give back up to the credit kept too little until the
  first booking's refund by hand is closed.
