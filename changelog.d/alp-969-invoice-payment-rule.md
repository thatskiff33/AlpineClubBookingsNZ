- **The Xero sync matches a booking change's credit note to a payment by the same rule as its later recounts (#5688).**
  The sync used to find the payment by a rule of its own. Both now use one
  rule, so they cannot pick different payments for the same invoice.

  The payment matched does not change where a payment records the invoice as
  its own. A card payment that is only linked to the invoice is no longer
  recalculated just because of that link, so the link alone no longer causes a
  refund mismatch email. Where a bank transfer is linked to the same invoice
  too, the sync now also rechecks that bank transfer, as later recounts do.
