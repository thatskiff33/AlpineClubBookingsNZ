- **Xero no longer emails a member the full price when their booking is edited
  while its invoice is being created (#5603).** When an edit raises what a
  credit-paid Internet Banking booking owes, the member's booking-changed email
  asks for the amount due after their credit. If the booking's Xero invoice was
  being created at that moment, Xero could still email it at the full price,
  then or when an officer retried it. Xero is now told not to email that
  invoice in either case, once the change is recorded against it, moments after
  the edit is saved. If Xero is already being asked to send the email by then,
  that email can still go. An invoice waiting to be created, or that had already
  failed, behaves as before. If the edit was saved without emailing the member,
  Xero no longer emails that invoice either, so the member may get no request
  for payment. That gap is being fixed separately.
