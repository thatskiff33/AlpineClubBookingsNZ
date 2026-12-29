- **Confirming subscription billing no longer fails when a Xero check adds a
  member's subscription row at that moment (ALP-1263).** If a paid-status check
  recorded a member's subscription for the year just as an officer confirmed the
  billing run, or as a membership approval billed the new member, the whole run
  could fail and save nothing. The run now uses the row the check added. If that
  row, or one an officer has just marked as paid, shows the member has already
  paid or already has a Xero invoice, nobody is billed and the page asks for a
  fresh preview, which leaves that member out. A membership approval in that
  case still goes through, with the existing warning that billing could not be
  queued; bill anyone else in that application from the billing page. Before, a
  member marked as paid in the moment between the run's check and its charge
  could still be charged. Setting up a lodge account can no longer fail in the
  same way. Nothing to do after upgrading.
