- **When you make a booking's invoice in Xero by hand, the app now asks for its
  number, so the member's payment is matched to it (ALP-1295).** Where Xero had
  refused a booking's invoice, **Resolve (fixed in Xero)** closed the operation
  with only a reason. The app never learned which invoice you made. The member's
  payment matched nothing, and a booking holding its beds for a bank transfer
  could be cancelled when the hold ran out, with the money already in the bank.

  **Resolve** now asks for the invoice's number for every failed booking invoice,
  and for every failed extra invoice for a booking change. The app checks the
  invoice in Xero, links it, and picks up any payment already on it. If no invoice
  is needed, or it was billed another way, say that instead. Where Xero never
  answered for a booking's own invoice, the app still takes only a number or a
  **Retry**, because the invoice may be there. It remembers that even when a later
  Retry fails for another reason, and then takes an invoice for the amount it
  first sent or for what the booking is worth now.

  This works for an operation marked non-replayable too, and for an invoice the
  app never got as far as sending.

  Operations resolved before this keep no number, and one cannot be added. The
  after-deploy step says how to find them. The steps are in
  [the Xero guide](../docs/guides/xero.md#resolve-a-bookings-failed-invoice).
