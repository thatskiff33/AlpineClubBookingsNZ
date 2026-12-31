- **A second card payment on a group booking now reaches the member-money
  journal (ALP-1367).** When every joiner in a group is refunded in full, the group
  stays open, and the organiser can pay again by card for someone who joins later.
  The journal recorded only the first payment. It now records each card payment once,
  and a refund for a joiner is set aside against the payment that paid for them before
  the app asks Stripe for it. The checks on group payments, refunds and Stripe fees
  read each payment on its own, so a group paid twice is no longer listed as a
  mismatch.

  The booking refund check now also lists a card refund whose amount differs from its
  journal entry, even by one cent. It only reports.

  Entries already in the journal do not change. What members and organisers are
  charged or refunded, their emails and what is sent to Xero stay the same.
