- **A card booking invoice repaired with Retry on Xero Operations now finishes
  as Succeeded, and the site no longer misreads whether an invoice email went
  out (#5420).** When Xero raised a booking invoice but could not record the
  card payment, an officer's Retry recorded the payment and the row still
  stayed Partial, saying "the invoice email still failed. Send the invoice from
  Xero." No email was ever due on a card payment. The cause was in how the site
  stored the result: it blanked every value kept under a name containing
  "email", and then read the blank as a failed email.

  The result is now stored under names that are kept. So a repaired card
  invoice closes as Succeeded with no message; an invoice email the club
  deliberately held back (the booking's "No emails" switch, the choice made
  when an administrator created the booking, or a test copy of the site) reads
  as held back; and a real failure reads as failed, with its cause. The booking
  page warns that a member was not sent their invoice only when that is true.

  A group organiser's booking page now says "Invoice emailed" only when Xero
  accepted the email. It used to say so for every finished group invoice,
  including one the club had held back; those now read "Invoice raised".
  So does a group invoice finished before 12 November 2026 (#4919), which did
  not record whether Xero accepted the email, even where it was sent.
  While an upgrade is switching over, or after rolling back to an earlier
  release, a group invoice finished by this release can read "Invoice raised"
  on the earlier one although it was emailed.

  Rows stored before this release keep their blanked values. A card invoice row
  left Partial by an earlier repair can be closed by pressing Retry once: it
  finishes as Succeeded and no second payment is recorded. An Internet Banking
  invoice row whose email failed still reads as failed, as before, and Retry
  still refuses to record a payment against it.
