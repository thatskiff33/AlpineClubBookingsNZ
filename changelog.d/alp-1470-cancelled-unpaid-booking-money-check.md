- **A cancelled booking nobody paid is no longer listed for good as missing its
  money lines (#5950).** When a bank-transfer booking is invoiced and then
  cancelled before anyone pays, Xero clears the invoice with a credit note. The
  app then shows that amount as refunded, although no money moved, and the
  nightly money check listed the booking under **Needs Attention** with nothing
  an officer could do about it.

  The check now leaves such a booking out, but only when the credit note's own
  record shows it cleared an unpaid invoice for exactly that amount. A booking
  with any payment, refund or account credit, or a figure one cent out, is still
  listed. So is one whose credit note was raised before your site ran the
  release with #3535 (late September 2026), because those notes did not record
  why they were raised.

  A booking whose price was raised before it was cancelled unpaid also stays
  listed, because the app's refunded figure is then lower than the credit note.

  The back-post's dry run follows the same rule and says there is nothing to
  post. No stored record changes, and there is nothing to run after you upgrade.
