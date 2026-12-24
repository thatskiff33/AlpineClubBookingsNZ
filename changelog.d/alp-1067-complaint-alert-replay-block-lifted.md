- **Officers no longer receive a late complaint alert about an address whose
  block has already been lifted (#5568).** When a copy of the **Admin Email
  Complaint** alert could not be sent the first time, the email retry job sent
  it later without checking the block again, so it could say an address was
  blocked after an officer had lifted the block. The retry job now checks
  first. If the block was lifted since the alert was raised, that copy is not
  sent and moves to the email-failure review queue with the reason. That
  holds even if the address has been blocked again since; a new complaint
  sends its own alert, and so does the same complaint delivered again after the
  lift if the address is blocked by then; before, that second alert could be
  lost. An alert whose block still stands is retried as before. Nothing to do
  after upgrading.
