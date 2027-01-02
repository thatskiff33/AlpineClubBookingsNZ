- **A booking and the credit note it shares with another booking now change
  together when Xero is read (#5685).** When a booking is cut in price and the
  treasurer uses its credit note on another booking's invoice, the sync now
  updates both bookings in one step, and a cancellation at that moment waits for
  it. Before, the first booking's refunded figure was out of date for a moment: one
  paid $400 by bank transfer, with a $50 credit note just used elsewhere, still
  showed $0 refunded, which a cancellation could have refunded in full instead of
  $350. Taking the note off the invoice, or moving or cancelling it, is covered
  too.
