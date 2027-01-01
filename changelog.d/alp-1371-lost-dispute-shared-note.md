- **A lost card dispute now counts in full when two bookings share a Xero credit note (ALP-1371).**
  A booking paid $400 by card and was cut to $350, and its $50 credit note paid part of another booking's
  $400 invoice, so $750 came in. If the bank then took back all $400 of the card payment, cancelling the
  other booking still gave back $400: $800 in all. It now gives back $350. The app corrects the other
  booking when Stripe reports the dispute lost, and again if Stripe later reports it won. Money already
  taken off a refund owed by hand is not counted twice. Disputes recorded before this version are
  corrected when the first booking's refunds next change or Xero next syncs the note.
