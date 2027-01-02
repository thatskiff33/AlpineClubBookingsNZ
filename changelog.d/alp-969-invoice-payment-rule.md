- **The Xero sync matches a booking change's credit note to a payment by the same rule as its later recounts (#5688).**
  The sync used to find the payment by a rule of its own. Both now use one
  rule, so they cannot pick different payments for the same invoice.

  Nothing changes for a payment that records its own Xero invoice. Where a
  card payment is only linked to the invoice, the sync no longer recalculates
  that card payment, and no longer emails officers a refund mismatch the credit
  note could never settle. Where a bank transfer is linked to the same invoice
  too, the credit note now counts on the bank transfer instead of being skipped.
