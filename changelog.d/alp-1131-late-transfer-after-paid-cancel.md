- **A bank transfer that arrives after a paid booking was cancelled is now owed
  back (ALP-1131).** When a booking was paid by bank transfer, in full or in
  part, and then cancelled, the app ignored any more money that arrived on the
  same Xero invoice. The extra now raises one task in **Money to settle**, for
  the extra only, never for what the cancellation policy kept. Where the app
  cannot tell how much was paid before the cancellation, it raises no task and
  emails admins once for each booking and higher invoice total. If Xero sends an
  old invoice again, a task or an email can appear for extra money somebody
  already returned by hand, so check the invoice and the bank statement before
  paying: dismiss the task as **Already paid another way** if the money was sent
  back.
