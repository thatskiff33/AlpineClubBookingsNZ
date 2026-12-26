- **A bank transfer that arrives after a paid booking was cancelled is now owed
  back (ALP-1131).** When a booking was paid by bank transfer, in full or in
  part, and then cancelled, the app ignored any more money that arrived on the
  same Xero invoice. The extra now raises one task in **Money to settle**, for
  the extra only, never for what the cancellation policy kept. The app
  acts only once Xero shows the invoice as paid. Where it cannot tell how much
  was paid before the cancellation, it raises no task. If the invoice then shows
  more than the app's receipts hold, it emails every admin who can edit Finance
  (*Money on a cancelled booking's invoice*), once for each higher invoice total;
  a later email asks only about what is new. The email cannot be switched off,
  and one that reached nobody after three tries shows in **Stuck States**. If
  Xero sends an old invoice again, a task or an email can appear for extra money somebody
  already returned by hand, so check the invoice and the bank statement before
  paying: dismiss the task as **Already paid another way** if the money was sent
  back.
