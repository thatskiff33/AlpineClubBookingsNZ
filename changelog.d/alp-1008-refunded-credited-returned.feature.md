- **The Refunded / Credited tile on Finance > Payments no longer counts a Xero
  credit note on a payment that was never paid, and a never-paid row says when
  a Xero credit note reduced its invoice (ALP-1008).** The tile used to add
  every stored refunded total. It now counts refunds and credits on payments
  that took money: card and bank-transfer refunds, cancellation credit, and
  Xero credit notes on paid invoices. A never-paid row still shows its net
  amount, and a line beneath it says the invoice was reduced by a Xero credit
  note and that nothing was paid. Sorting by Settlement now follows what the
  Settlement column shows, and no longer counts issued cancellation credit
  twice. For AI apps and diagnostics, each payment's `refundedAmountCents`
  (`refunded_amount_cents` in diagnostics) stays the stored total; the AI
  app's list summary `refundedCents` follows the tile and is now the returned
  total. Each payment now also says whether a payment was taken and its
  returned figure.
