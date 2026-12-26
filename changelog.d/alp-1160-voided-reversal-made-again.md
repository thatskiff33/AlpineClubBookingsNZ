- **A failed card refund's reversal invoice that was voided in Xero and made
  again can now be recorded (ALP-1160).** When a card refund fails after its
  credit note reached Xero, an invoice there puts the money back. If that invoice
  was voided, say to fix its coding, and made again, the app refused the new
  number as already on record. It then counted the failed refund's credit note
  again. With a $50 refund and a failed $30 refund paid by bank, Xero stood at $80
  and the app at $110, so the next $30 card refund got no credit note and Xero
  ended $30 short.

  The job now offers **Record its replacement** once every invoice recorded for
  it has been voided or deleted in Xero, whether the app or an officer made the
  first one. The app checks the new invoice as it did the first, then counts it
  once, and a succeeded or partial job shows which invoice replaced its own. The
  button waits until the app has heard of the void. If no new invoice is made,
  Xero stays over-credited by that refund, unless its own credit note was voided
  too, and the app now says so. Record the new invoice's payment into the Stripe
  account in Xero yourself. See
  [Payments](../docs/guides/payments.md#when-the-reversal-invoice-was-voided-and-made-again).
