- **Retry no longer invoices a cancelled booking that owes nothing (ALP-1294).**
  Where a booking's Xero invoice had failed and the booking was then cancelled
  unpaid, pressing Retry raised the invoice and, for a bank transfer, had Xero
  email it to the member. Now nothing is raised, and the operation closes and
  says why. A cancelled booking that had been paid by card still gets its
  invoice, because Xero needs it to show what the club kept, but nobody is
  emailed. The whole card payment goes on it, and the refund's credit note takes
  the refunded part back out: for $200 paid and $150 refunded, Xero shows the $50
  kept. A booking paid wholly with account credit gets no invoice where the member
  got all of it back. Where the club kept some, the invoice is raised and the
  treasurer can use several of the member's credit notes. Sync no longer spends
  that credit twice or alerts officers for allocating what was kept. It tells them
  only what changed in Xero since the last sync: a cut or removal at its own
  amount, or the part of a rise above what was kept.
  If a refund's note is missing,
  the app now queues it. Where a booking is cancelled in the moments its invoice is being raised, nobody is emailed and the
  treasurer gets a task on **Xero Operations** for anything still due, and one for
  any card money the invoice was too small to hold. Pressing Retry after a cancel
  no longer raises an extra invoice for a change the first invoice missed; if the
  member had paid for that change by card, the treasurer is told. Separately,
  the app now records an invoice's id as soon as Xero makes it, so a Retry after a
  database delay links that invoice instead of making a second one.
