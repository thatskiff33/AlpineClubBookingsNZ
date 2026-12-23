- **Xero no longer emails a member the full price when their booking is edited
  while its invoice is being created (#5603).** An edit that raises what a
  credit-paid Internet Banking booking owes emails the member the amount due
  after their credit. If the booking's Xero invoice was being created at that
  moment, Xero could still email it at the full price, then or when an officer
  retried it. Xero is now told not to email that invoice in either case, unless
  the edit is saved once Xero has already been asked, or is just being asked, to
  send the email. An invoice waiting to be created, or that had already failed, behaves
  as before.
