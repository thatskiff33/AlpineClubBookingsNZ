- **Retry no longer mistakes a bank transfer for a booking's missing card payment
  without telling anyone (ALP-1312).** Say a $200 booking's Xero invoice holds a $100
  bank transfer, and the app's own $100 card payment fails. A second $100 transfer
  arrives, and an officer presses **Retry**. The app used to take that transfer as the
  card payment and close the operation, so the card payment was never in Xero. Retry
  now looks for the app's own reference first. Where only the amount matches, it still
  closes and sends no second payment, because that may be the card payment typed in by
  hand, but **Xero → Operations** now asks someone to check which it is. The same holds
  where Xero never answered the card payment; Retry used to send another then.

  After sending a missing card payment, Retry also reads the invoice once to see that
  the payment is there before it records it. If it is not, the operation stays open and
  says to press Retry again after ten minutes. If the invoice cannot be read, the next
  Retry finds the payment and never sends a second. This adds one Xero call to such a
  Retry. Nothing to do after upgrading: see [Xero](../docs/guides/xero.md).
