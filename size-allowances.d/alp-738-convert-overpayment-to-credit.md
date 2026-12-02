# Size allowance for #5204 (converting an overpayment into credit)

The conversion itself lives in its own modules (`xero-cash-credit-conversion.ts`,
`xero-cash-credit-backing.ts`), and the source a request names is resolved in
`policies/member-credit.ts`. What is left below is the call at each step of
the two-person adjustment that already decides the same thing for a grant
account.

file: src/lib/member-credit.ts
lines: 1236
reason: the request and its approval store, check and stamp the converted
  document in the same transaction and under the same member key that already
  validate and write the adjustment; the fresh Xero read sits just before that
  transaction, beside the club-format read the approval already makes there.
  The refusal of an own-money grant after a conversion is one call at each of
  the same two seams, under that key (`xero-cash-credit-earlier-grants.ts`).

file: src/lib/xero-booking-invoices.ts
lines: 1633
reason: a card invoice run whose credit allocation only has to wait hands
  itself back to the outbox (#5204 review). The helpers live in
  `xero-booking-invoice-wait.ts`; what stays is the run's outcome built once
  for both its completion and its hand-back, the catch at the allocation call,
  and the replay's read of the kept outcome, each at the seam it changes.

function: src/lib/xero-booking-invoices.ts#createXeroInvoiceForBooking
lines: 985
reason: the same three seams sit inside the one run that raises the invoice,
  records the payment and allocates the credit; splitting that run would move
  its shared state (the payment and email outcomes) across a new boundary for
  a few lines.
