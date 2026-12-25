- **Log lines that end in structured data hide secrets in the words before it
  too.** Before, only the addresses there were hidden. An email address or a
  phone number in those words is replaced on its own, so a stored Xero failure
  message keeps the sentence that says what went wrong. Sentry receives none of
  the words in front when they hold one, as before. Log lines and messages saved
  before the upgrade are not changed.
